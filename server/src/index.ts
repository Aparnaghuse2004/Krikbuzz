import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import http from 'node:http';
import { Server } from 'socket.io';
import { createAdapter } from '@socket.io/redis-adapter';
import Redis from 'ioredis';
import { PrismaClient, Prisma } from '@prisma/client';
import { z } from 'zod';
import { fallbackCommentary, isLegalDelivery, nextBatterIndex, overText, predictionPoints, supportedMatchQuestion } from './domain.js';
import { aiConfigured, answerWithAi, generateAiCommentary } from './ai.js';
import { hashPassword, issueToken, maySimulate, verifyPassword, verifyToken } from './security.js';
import { interceptBallPackets, SocketDeliveryOrder } from './delivery.js';

const prisma = new PrismaClient();
const redis = new Redis(process.env.REDIS_URL ?? 'redis://localhost:6379', { lazyConnect: true });
const app = express();
const server = http.createServer(app);
const io = new Server(server, { path: '/ws', cors: { origin: process.env.CLIENT_ORIGIN ?? 'http://localhost:5173' } });
const JWT_SECRET = process.env.JWT_SECRET ?? 'development-only-change-me-32-chars';
if (process.env.NODE_ENV === 'production' && (!process.env.JWT_SECRET || process.env.JWT_SECRET.length < 32)) throw new Error('JWT_SECRET must contain at least 32 characters in production');
type AuthUser = { id: string; role: 'FAN' | 'ADMIN'; name: string; email: string };
let redisReady = false;

app.use(cors({ origin: process.env.CLIENT_ORIGIN ?? 'http://localhost:5173' })); app.use(express.json({ limit: '32kb' }));
app.use((req, _res, next) => { (req as any).requestId = crypto.randomUUID(); next(); });
type AsyncHandler = (req: express.Request, res: express.Response, next: express.NextFunction) => Promise<unknown>;
const asyncRoute = (fn: AsyncHandler): express.RequestHandler => (req, res, next) => { void Promise.resolve(fn(req, res, next)).catch(next); };
const auth = (req: express.Request, res: express.Response, next: express.NextFunction) => {
  const token = req.headers.authorization?.replace(/^Bearer\s+/i, '');
  const user = token ? verifyToken(token, JWT_SECRET) : null;
  if (!user) return res.status(401).json({ error: 'Authentication required' });
  (req as any).user = user; next();
};
const admin = (req: express.Request, res: express.Response, next: express.NextFunction) => { if (!maySimulate((req as any).user?.role)) return res.status(403).json({ error: 'Admin access required' }); next(); };
const userOf = (req: express.Request): AuthUser => (req as any).user;
const paramId = (req: express.Request) => String(req.params.id);

async function scorecard(matchId: string) {
  const match = await prisma.match.findUnique({ where: { id: matchId } }); if (!match) return null;
  const balls = await prisma.ball.findMany({ where: { matchId, innings: match.currentInnings }, orderBy: { seq: 'desc' }, take: 12 });
  const legal = await prisma.ball.count({ where: { matchId, innings: match.currentInnings, isLegal: true } });
  const runs = await prisma.ball.aggregate({ where: { matchId, innings: match.currentInnings }, _sum: { totalRuns: true } });
  const wickets = await prisma.ball.count({ where: { matchId, innings: match.currentInnings, isWicket: true } });
  return { ...match, totalRuns: runs._sum.totalRuns ?? 0, totalWickets: wickets, legalBalls: legal, currentOver: Math.floor(legal / 6), overs: overText(legal), runRate: legal ? Number(((runs._sum.totalRuns ?? 0) * 6 / legal).toFixed(2)) : 0, recentBalls: balls.reverse() };
}
function ballWire(ball: any, score: any) { return { type:'ball', seq:ball.seq, matchId:ball.matchId, innings:ball.innings, overNumber:ball.overNumber, ballNumber:ball.ballNumber, runs:ball.runs, extras:ball.extras, totalRuns:ball.totalRuns, isWicket:ball.isWicket, isLegal:ball.isLegal, batter:ball.batter, bowler:ball.bowler, commentary:ball.commentary?.text, score:{runs:score.totalRuns,wickets:score.totalWickets,overs:score.overs,runRate:score.runRate}, timestamp:ball.createdAt.toISOString() }; }
const commentaryQueue: any[] = [];
let commentaryWorkerRunning = false;
const COMMENTARY_QUEUE_LIMIT = Math.max(10, Number(process.env.AI_QUEUE_LIMIT || 100));
async function persistCommentary(ball: any, text: string, status: 'READY' | 'FAILED') {
  try {
    await prisma.$transaction(async tx => {
      await tx.commentary.upsert({ where: { matchId_ballSeq: { matchId: ball.matchId, ballSeq: ball.seq } }, create: { matchId: ball.matchId, ballSeq: ball.seq, text, status }, update: { text, status } });
      await tx.ball.update({ where: { matchId_seq: { matchId: ball.matchId, seq: ball.seq } }, data: { commentaryStatus: status } });
    });
    io.to(`match:${ball.matchId}`).emit('commentary', { type: 'commentary', seq: ball.seq, text, status: status === 'READY' && text.startsWith('[AI] ') ? 'AI' : 'FALLBACK' });
  } catch (error) { console.error('commentary persistence failed', error); }
}
async function runCommentaryWorker() {
  if (commentaryWorkerRunning) return;
  commentaryWorkerRunning = true;
  try {
    while (commentaryQueue.length) {
      const ball = commentaryQueue.shift();
      const generated = await generateAiCommentary(ball);
      const text = generated ? `[AI] ${generated}` : `[Fallback] ${fallbackCommentary(ball)}`;
      await persistCommentary(ball, text, generated ? 'READY' : 'FAILED');
      // Provider free tiers are commonly RPM limited; cap this service at a
      // configurable pace and let bounded-queue overflow become explicit fallback.
      await new Promise(resolve => setTimeout(resolve, Math.max(0, Number(process.env.AI_MIN_INTERVAL_MS || 6500))));
    }
  } finally { commentaryWorkerRunning = false; if (commentaryQueue.length) void runCommentaryWorker(); }
}
function enqueueCommentary(ball: any) {
  if (!aiConfigured()) {
    void persistCommentary(ball, `[Fallback] ${fallbackCommentary(ball)}`, 'FAILED');
    return;
  }
  if (commentaryQueue.length >= COMMENTARY_QUEUE_LIMIT) {
    void persistCommentary(ball, `[Fallback] ${fallbackCommentary(ball)}`, 'FAILED');
    return;
  }
  commentaryQueue.push(ball);
  void runCommentaryWorker();
}

app.get('/api/health', (_req,res)=>res.json({status:'ok'}));
app.post('/api/auth/signup', asyncRoute(async(req,res)=>{const v=z.object({email:z.string().email().max(254),password:z.string().min(8).max(100),name:z.string().trim().min(1).max(80)}).parse(req.body); const passwordHash=await hashPassword(v.password); const user=await prisma.user.create({data:{name:v.name,email:v.email.toLowerCase(),passwordHash,role:'FAN'}}); const token=issueToken({id:user.id,name:user.name,email:user.email,role:user.role},JWT_SECRET);res.status(201).json({token,user:{id:user.id,name:user.name,email:user.email,role:user.role}});}));
app.post('/api/auth/login',asyncRoute(async(req,res)=>{const v=z.object({email:z.string().email(),password:z.string().min(1)}).parse(req.body);const user=await prisma.user.findUnique({where:{email:v.email.toLowerCase()}});if(!user||!await verifyPassword(v.password,user.passwordHash))return res.status(401).json({error:'Invalid email or password'});const token=issueToken({id:user.id,name:user.name,email:user.email,role:user.role},JWT_SECRET);res.json({token,user:{id:user.id,name:user.name,email:user.email,role:user.role}});}));
app.get('/api/matches',asyncRoute(async(_req,res)=>{const matches=await prisma.match.findMany({orderBy:{createdAt:'asc'}});res.json(await Promise.all(matches.map(async m=>await scorecard(m.id))))}));
app.get('/api/matches/:id/balls',asyncRoute(async(req,res)=>{const matchId=paramId(req);const since=z.coerce.number().int().nonnegative().default(0).parse(req.query.since);const limit=Math.min(1000,z.coerce.number().int().positive().default(500).parse(req.query.limit));const balls=await prisma.ball.findMany({where:{matchId,seq:{gt:since}},orderBy:{seq:'asc'},take:limit+1,include:{commentary:true}});const more=balls.length>limit;const page=balls.slice(0,limit);const events=await Promise.all(page.map(async b=>ballWire(b,await scoreAt(matchId,b.seq))));res.json({balls:events,nextSince:more?page[page.length-1].seq:null,hasMore:more});}));
app.post('/api/matches/:id/predictions',auth,asyncRoute(async(req,res)=>{const u=userOf(req);const v=z.object({innings:z.number().int().positive(),over:z.number().int().positive(),bucket:z.enum(['0-5','6-10','11+'])}).parse(req.body);const matchId=paramId(req);try{const p=await prisma.$transaction(async tx=>{const m=await tx.match.findUnique({where:{id:matchId}});if(!m)throw Object.assign(new Error('Match not found'),{statusCode:404});const nextOver=m.legalBalls===0?1:Math.floor((m.legalBalls-1)/6)+2;if(v.innings!==m.currentInnings||v.over!==nextOver)throw Object.assign(new Error('Predictions for this over are locked'),{statusCode:409});return tx.prediction.create({data:{userId:u.id,matchId,innings:v.innings,overNumber:v.over-1,bucket:v.bucket}});},{isolationLevel:Prisma.TransactionIsolationLevel.Serializable});res.status(201).json(p);}catch(e){if(e instanceof Prisma.PrismaClientKnownRequestError&&(e.code==='P2002'||e.code==='P2034'))return res.status(409).json({error:'Prediction already submitted or over has started'});if(e instanceof Error&&'statusCode'in e)return res.status((e as any).statusCode).json({error:e.message});throw e;}}));
app.get('/api/matches/:id/leaderboard',asyncRoute(async(req,res)=>{const matchId=paramId(req);const rows=await prisma.prediction.groupBy({by:['userId'],where:{matchId},_sum:{points:true},_count:{_all:true}});const exact=await prisma.prediction.groupBy({by:['userId'],where:{matchId,points:10},_count:{_all:true}});const users=await prisma.user.findMany({where:{id:{in:rows.map(r=>r.userId)}},select:{id:true,name:true}});const result=rows.map(r=>({user:users.find(u=>u.id===r.userId),points:r._sum?.points??0,totalPredictions:typeof r._count==='number'?r._count:r._count._all??0,correctPredictions:exact.find(x=>x.userId===r.userId)?(typeof exact.find(x=>x.userId===r.userId)!._count==='number'?exact.find(x=>x.userId===r.userId)!._count:(exact.find(x=>x.userId===r.userId)!._count as any)._all):0})).sort((a,b)=>b.points-a.points);res.json(result.map((r,i)=>({rank:i+1,...r})));}));
app.get('/api/matches/:id/chat',auth,asyncRoute(async(req,res)=>{const limit=Math.min(100,z.coerce.number().int().positive().default(50).parse(req.query.limit));const messages=await prisma.chatMessage.findMany({where:{matchId:paramId(req)},include:{user:{select:{id:true,name:true}}},orderBy:{createdAt:'desc'},take:limit});res.json({messages:messages.reverse()});}));
const abusive=/(\b(kill you|racial slur|go die|rape you)\b)/i;
const localChatWindows=new Map<string,number[]>();
async function takeChatRateLimit(userId:string) {
  try {
    const key=`chat:${userId}`; const now=Date.now();
    const count=Number(await redis.eval("redis.call('zremrangebyscore', KEYS[1], '-inf', ARGV[1]); local n=redis.call('zcard', KEYS[1]); if n >= 5 then return n end; redis.call('zadd', KEYS[1], ARGV[1], ARGV[2]); redis.call('pexpire', KEYS[1], 10000); return n + 1",1,key,now-10000,`${now}:${crypto.randomUUID()}`));
    return count<=5;
  } catch {
    const now=Date.now();const times=(localChatWindows.get(userId)||[]).filter(t=>now-t<10000);const allowed=times.length<5;if(allowed)times.push(now);localChatWindows.set(userId,times);return allowed;
  }
}
async function moderateChat(text:string){if(abusive.test(text))return false;try{const provider=process.env.AI_PROVIDER;let result='ALLOW';if(provider==='groq'&&process.env.GROQ_API_KEY){const r=await fetch('https://api.groq.com/openai/v1/chat/completions',{method:'POST',signal:AbortSignal.timeout(3000),headers:{Authorization:`Bearer ${process.env.GROQ_API_KEY}`,'Content-Type':'application/json'},body:JSON.stringify({model:'llama-guard-3-8b',temperature:0,max_tokens:5,messages:[{role:'user',content:`Classify as ALLOW or BLOCK. Block threats, targeted harassment, hate speech, explicit abuse. Ordinary sports criticism is ALLOW. Message: ${text}`}]} )});if(r.ok){const j:any=await r.json();result=j.choices?.[0]?.message?.content?.toUpperCase()||'ALLOW';}}
if(provider==='openrouter'&&process.env.OPENROUTER_API_KEY){const r=await fetch('https://openrouter.ai/api/v1/chat/completions',{method:'POST',signal:AbortSignal.timeout(3000),headers:{Authorization:`Bearer ${process.env.OPENROUTER_API_KEY}`,'Content-Type':'application/json'},body:JSON.stringify({model:'openai/gpt-4o-mini',temperature:0,max_tokens:5,messages:[{role:'user',content:`Classify as ALLOW or BLOCK. Block threats, targeted harassment, hate speech and explicit abuse. Ordinary cricket criticism is ALLOW. Message: ${text}`} ]})});if(r.ok){const j:any=await r.json();result=j.choices?.[0]?.message?.content?.toUpperCase()||'ALLOW';}}
if(provider==='gemini'&&process.env.GEMINI_API_KEY){const r=await fetch(`https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent?key=${process.env.GEMINI_API_KEY}`,{method:'POST',signal:AbortSignal.timeout(3000),headers:{'Content-Type':'application/json'},body:JSON.stringify({contents:[{parts:[{text:`Reply only ALLOW or BLOCK. Block threats, targeted harassment, hate speech and explicit abuse; allow sports criticism. Message: ${text}`}]}],generationConfig:{temperature:0,maxOutputTokens:5}})});if(r.ok){const j:any=await r.json();result=j.candidates?.[0]?.content?.parts?.[0]?.text?.toUpperCase()||'ALLOW';}}
return !result.includes('BLOCK');}catch(e){console.warn('moderation provider failed; deterministic fallback used',e instanceof Error?e.message:e);return !abusive.test(text);}}
app.post('/api/matches/:id/chat',auth,asyncRoute(async(req,res)=>{const u=userOf(req);const text=z.string().trim().min(1).max(500).parse(req.body.text);if(!await takeChatRateLimit(u.id))return res.status(429).json({error:'You are sending messages too quickly'});if(!await moderateChat(text))return res.status(422).json({error:'Message rejected by moderation'});const message=await prisma.chatMessage.create({data:{matchId:paramId(req),userId:u.id,text,moderationStatus:'APPROVED'}});const wire={...message,user:{id:u.id,name:u.name}};io.to(`match:${paramId(req)}`).emit('chat',wire);res.status(201).json(wire);}));
app.post('/api/matches/:id/ask',auth,asyncRoute(async(req,res)=>{const question=z.string().trim().min(3).max(500).parse(req.body.question);const matchId=paramId(req);const m=await prisma.match.findUnique({where:{id:matchId}});if(!m)return res.status(404).json({error:'Match not found'});const lower=question.toLowerCase();const supported=supportedMatchQuestion(question);if(!supported)return res.json({answer:"I don't have enough match data to answer that yet."});const where: Prisma.BallWhereInput={matchId,innings:m.currentInnings};const [runs,wickets,legal,boundaries,top,last,allBalls]=await Promise.all([prisma.ball.aggregate({where,_sum:{totalRuns:true}}),prisma.ball.count({where:{...where,isWicket:true}}),prisma.ball.count({where:{...where,isLegal:true}}),prisma.ball.count({where:{...where,runs:{in:[4,6]}}}),prisma.ball.groupBy({by:['batter'],where,_sum:{runs:true},orderBy:{_sum:{runs:'desc'}},take:1}),prisma.ball.findFirst({where,orderBy:{seq:'desc'}}),prisma.ball.findMany({where,orderBy:{seq:'asc'},select:{seq:true,overNumber:true,totalRuns:true,isWicket:true}})]);const lastOverNumber=allBalls.at(-1)?.overNumber??0;const lastOver=allBalls.filter(b=>b.overNumber===lastOverNumber);const facts={innings:m.currentInnings,battingTeam:m.battingTeam,score:runs._sum.totalRuns??0,wickets,legalBalls:legal,overs:overText(legal),runRate:legal?Number(((runs._sum.totalRuns??0)*6/legal).toFixed(2)):0,boundaries,topScorer:top[0]?{name:top[0].batter,runs:top[0]._sum.runs??0}:null,lastOver:{number:lastOverNumber+1,runs:lastOver.reduce((n,b)=>n+b.totalRuns,0),wickets:lastOver.filter(b=>b.isWicket).length},lastDelivery:last?{batter:last.batter,bowler:last.bowler,runs:last.totalRuns,wicket:last.isWicket}:null};let answer:string|null=null;if(/top scorer/.test(lower))answer=facts.topScorer?`${facts.topScorer.name} is the top scorer with ${facts.topScorer.runs} batter runs.`:null;else if(/wicket/.test(lower))answer=`${facts.wickets} wickets have fallen.`;else if(/run rate/.test(lower))answer=`The current run rate is ${facts.runRate.toFixed(2)}.`;else if(/last over/.test(lower))answer=`Over ${facts.lastOver.number} has ${facts.lastOver.runs} runs and ${facts.lastOver.wickets} wickets.`;else if(/last delivery|last ball/.test(lower))answer=facts.lastDelivery?`The last delivery was bowled by ${facts.lastDelivery.bowler} to ${facts.lastDelivery.batter}; it added ${facts.lastDelivery.runs} runs${facts.lastDelivery.wicket?' and a wicket':''}.`:null;else if(/boundar/.test(lower))answer=`${facts.boundaries} boundaries have been hit in this innings.`;else answer=`${m.battingTeam} are ${facts.score}/${facts.wickets} after ${facts.overs} overs.`;const ai=await answerWithAi(question,facts);res.json({answer:ai||answer||"I don't have enough match data to answer that yet."});}));
app.post('/api/matches/:id/simulate',auth,admin,asyncRoute(async(req,res)=>{const action=z.enum(['start','pause','step']).parse(req.body.action);await redis.set(`sim:${paramId(req)}:control`,action);res.json({status:action});}));

io.use((socket,next)=>{const token=socket.handshake.auth?.token||socket.handshake.query.token;const user=token?verifyToken(String(token),JWT_SECRET):null;if(token&&!user)return next(new Error('Unauthorized'));socket.data.user=user;next();});
io.on('connection',async socket=>{const matchId=String(socket.handshake.query.matchId||'demo');const since=Math.max(0,Number(socket.handshake.query.since||0));if(!Number.isSafeInteger(since)){socket.disconnect(true);return;}await socket.join(`match:${matchId}`);
  const socketPackets=socket as any;
  const rawPacket=socketPackets.packet.bind(socket);
  const ordered=new SocketDeliveryOrder<any>(since,delivery=>{
    const {_replayCommentary,...wire}=delivery;
    rawPacket({type:2,data:['ball',wire]});
    if(_replayCommentary)rawPacket({type:2,data:['commentary',{type:'commentary',seq:delivery.seq,text:_replayCommentary}]});
  },async(after,through)=>{const recovered:any[]=[];let cursor=after;while(cursor<through){const rows=await prisma.ball.findMany({where:{matchId,seq:{gt:cursor,lte:through}},orderBy:{seq:'asc'},take:500,include:{commentary:true}});if(!rows.length)break;const page=await Promise.all(rows.map(async b=>({...ballWire(b,await scoreAt(matchId,b.seq)),_replayCommentary:b.commentary?.text})));recovered.push(...page);cursor=rows[rows.length-1].seq;if(rows.length<500)break;}return recovered;},error=>console.error('socket delivery recovery failed',error));
  const restorePacket=interceptBallPackets(socketPackets,matchId,ordered);
  socket.once('disconnect',()=>{ordered.close();restorePacket();});
  try{const high=await prisma.ball.aggregate({where:{matchId},_max:{seq:true}});const watermark=high._max.seq??since;await ordered.replay(async cursor=>{const rows=await prisma.ball.findMany({where:{matchId,seq:{gt:cursor,lte:watermark}},orderBy:{seq:'asc'},take:500,include:{commentary:true}});const deliveries=await Promise.all(rows.map(async b=>({...ballWire(b,await scoreAt(matchId,b.seq)),_replayCommentary:b.commentary?.text})));return {deliveries,hasMore:rows.length===500};});}
  catch(e){console.error('socket replay failed',e);socket.emit('sync_error',{message:'Use ball history endpoint to recover'});}
});
async function scoreAt(matchId:string,seq:number){const b=await prisma.ball.findUnique({where:{matchId_seq:{matchId,seq}}});if(!b)return {totalRuns:0,totalWickets:0,overs:'0.0',runRate:0};const agg=await prisma.ball.aggregate({where:{matchId,innings:b.innings,seq:{lte:seq}},_sum:{totalRuns:true}});const legal=await prisma.ball.count({where:{matchId,innings:b.innings,isLegal:true,seq:{lte:seq}}});const wickets=await prisma.ball.count({where:{matchId,innings:b.innings,isWicket:true,seq:{lte:seq}}});return {totalRuns:agg._sum.totalRuns??0,totalWickets:wickets,overs:overText(legal),runRate:legal?Number(((agg._sum.totalRuns??0)*6/legal).toFixed(2)):0};}

async function seedDemo(){const existing=await prisma.match.findUnique({where:{id:'demo'}});if(!existing)await prisma.match.create({data:{id:'demo',name:'Krikbuzz Live · Demo T20',battingTeam:'Mumbai Mariners',bowlingTeam:'Chennai Kings'}});else if(existing.status==='COMPLETE')await prisma.match.update({where:{id:'demo'},data:{status:'LIVE',currentInnings:existing.currentInnings+1,battingTeam:'Mumbai Mariners',bowlingTeam:'Chennai Kings',totalRuns:0,totalWickets:0,legalBalls:0,currentOver:0,target:null}});}
const batters=['A. Sharma','R. Iyer','K. Patel','S. Khan','V. Rao','M. Das','N. Shah','P. Roy','H. Desai','L. Mehta','C. Jain'];const bowlers=['J. Singh','D. Kumar','A. Ali','T. Nair'];
async function deliver(){const m=await prisma.match.findUnique({where:{id:'demo'}});if(!m||m.status==='COMPLETE')return;const roll=Math.random();let kind:'run'|'wide'|'no-ball'|'bye'|'leg-bye'='run';let runs=0;let extras=0;let wicket=false;if(roll<.035){kind='wide';extras=1;}else if(roll<.065){kind='no-ball';extras=1;runs=Math.random()<.5?0:1;}else if(roll<.085){kind='bye';extras=1+Math.floor(Math.random()*2);}else if(roll<.10){kind='leg-bye';extras=1;}else if(roll<.145){wicket=true;}else{const hit=Math.random();runs=hit<.28?0:hit<.62?1:hit<.76?2:hit<.80?3:hit<.94?4:6;}const isLegal=isLegalDelivery(kind);const ball=await prisma.$transaction(async tx=>{const current=await tx.match.findUniqueOrThrow({where:{id:'demo'}});const currentLegal=await tx.ball.count({where:{matchId:'demo',innings:current.currentInnings,isLegal:true}});const currentSeq=(await tx.ball.aggregate({where:{matchId:'demo'},_max:{seq:true}}))._max.seq??0;const prior=await tx.ball.findMany({where:{matchId:'demo',innings:current.currentInnings},orderBy:{seq:'asc'},select:{runs:true,extras:true,extraType:true,isWicket:true,isLegal:true}});const outBatter=batters[nextBatterIndex(prior,batters.length)];const bowler=bowlers[Math.floor(currentLegal/6)%bowlers.length];const b=await tx.ball.create({data:{matchId:'demo',seq:currentSeq+1,innings:current.currentInnings,overNumber:Math.floor(currentLegal/6),ballNumber:currentLegal%6+1,batter:outBatter,bowler,runs,extras,extraType:kind==='run'?null:kind,totalRuns:runs+extras,isWicket:wicket,wicketType:wicket?'caught':null,isLegal,commentaryStatus:'PENDING'}});const nextLegal=currentLegal+(isLegal?1:0);const nextRuns=current.totalRuns+runs+extras;const nextWickets=current.totalWickets+(wicket?1:0);const inningsDone=nextLegal>=120||nextWickets>=10||(current.currentInnings%2===0&&current.target!==null&&nextRuns>=current.target);await tx.match.update({where:{id:'demo'},data:inningsDone&&current.currentInnings%2===1?{currentInnings:current.currentInnings+1,battingTeam:current.bowlingTeam,bowlingTeam:current.battingTeam,target:nextRuns+1,totalRuns:0,totalWickets:0,legalBalls:0,currentOver:0}:{...(inningsDone?{status:'COMPLETE' as const}:{totalRuns:nextRuns,totalWickets:nextWickets,legalBalls:nextLegal,currentOver:Math.floor(nextLegal/6)})}});if((isLegal&&nextLegal>0&&nextLegal%6===0)||inningsDone){const overNumber=isLegal&&nextLegal>0&&nextLegal%6===0?Math.floor(nextLegal/6)-1:Math.max(0,Math.floor((nextLegal-1)/6));const actual=(await tx.ball.aggregate({where:{matchId:'demo',innings:current.currentInnings,overNumber},_sum:{totalRuns:true}}))._sum.totalRuns??0;const pending=await tx.prediction.findMany({where:{matchId:'demo',innings:current.currentInnings,overNumber,scoredAt:null}});for(const p of pending)await tx.prediction.updateMany({where:{id:p.id,scoredAt:null},data:{points:predictionPoints(p.bucket as any,actual),scoredAt:new Date()}});}return b;},{isolationLevel:Prisma.TransactionIsolationLevel.Serializable});const liveScore=await scoreAt(ball.matchId,ball.seq);io.to('match:demo').emit('ball',ballWire(ball,liveScore));enqueueCommentary(ball);}
const leaderToken=crypto.randomUUID();let running=false;async function acquireLeader(){if(!redisReady)return true;const value=await redis.eval("if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('pexpire', KEYS[1], 8000) else return redis.call('set', KEYS[1], ARGV[1], 'PX', 8000, 'NX') end",1,'sim:demo:leader',leaderToken);return value==='OK'||value===1;}
async function simulationLoop(){if(running)return;running=true;while(true){try{if(await acquireLeader()){const ctl=redisReady?await redis.get('sim:demo:control'):null;if(ctl!=='pause'){const match=await prisma.match.findUnique({where:{id:'demo'}});if(match?.status==='COMPLETE')await prisma.match.update({where:{id:'demo'},data:{status:'LIVE',currentInnings:match.currentInnings+1,battingTeam:'Mumbai Mariners',bowlingTeam:'Chennai Kings',totalRuns:0,totalWickets:0,legalBalls:0,currentOver:0,target:null}});await deliver();if(ctl==='step')await redis.set('sim:demo:control','pause');}}}catch(e){console.error('simulator delivery failed',e);}await new Promise(r=>setTimeout(r,2500));}}
async function start(){if(process.env.REDIS_URL){try{await redis.connect();redisReady=true;io.adapter(createAdapter(redis.duplicate(),redis.duplicate()));}catch(e){console.warn('Redis unavailable; single-node socket mode active',e);}}else{console.log('REDIS_URL not configured; using single-node socket mode');}await seedDemo();const pending=await prisma.ball.findMany({where:{commentaryStatus:'PENDING'},orderBy:{seq:'asc'},take:COMMENTARY_QUEUE_LIMIT+1});for(const ball of pending)enqueueCommentary(ball);const port=Number(process.env.PORT||4000);server.listen(port,()=>console.log(`Krikbuzz API listening on ${port}`));void simulationLoop();}
app.use((err:any,_req:express.Request,res:express.Response,_next:express.NextFunction)=>{if(err instanceof z.ZodError)return res.status(400).json({error:'Invalid request',details:err.issues.map(i=>({path:i.path,message:i.message}))});if(err instanceof Prisma.PrismaClientKnownRequestError&&err.code==='P2002')return res.status(409).json({error:'Already exists'});console.error('request failed',err);res.status(500).json({error:'Internal server error'});});
async function shutdown(){console.log('Shutting down');io.close();server.close();await prisma.$disconnect();if(redisReady){try{await redis.quit();}catch{}}process.exit(0);}process.on('SIGTERM',shutdown);process.on('SIGINT',shutdown);
if(process.env.NODE_ENV!=='test')void start();
