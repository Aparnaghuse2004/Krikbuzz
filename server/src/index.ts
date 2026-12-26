import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import http from 'node:http';
import { Server } from 'socket.io';
import { createAdapter } from '@socket.io/redis-adapter';
import Redis from 'ioredis';
import { PrismaClient, Prisma } from '@prisma/client';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { z } from 'zod';
import { isLegalDelivery, nextBatterIndex, overText, predictionPoints } from './domain.js';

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
  try { const token = req.headers.authorization?.replace(/^Bearer\s+/i, ''); if (!token) throw new Error(); (req as any).user = jwt.verify(token, JWT_SECRET) as AuthUser; next(); }
  catch { res.status(401).json({ error: 'Authentication required' }); }
};
const admin = (req: express.Request, res: express.Response, next: express.NextFunction) => { if ((req as any).user?.role !== 'ADMIN') return res.status(403).json({ error: 'Admin access required' }); next(); };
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
function fallbackCommentary(b: any) { if (b.isWicket) return `Huge breakthrough! ${b.batter} is dismissed.`; if (b.totalRuns===6) return `Smashed away! ${b.batter} clears the ropes for six.`; if (b.totalRuns===4) return `Driven beautifully through the field for four.`; if (b.extras) return `${b.extras} extra${b.extras>1?'s':''} added to the total.`; if (!b.totalRuns) return `A dot ball from ${b.bowler}; neatly defended.`; return `A sharp ${b.totalRuns} keeps the scoreboard moving.`; }
let lastAiCommentaryAt = 0;
const AI_COMMENTARY_INTERVAL = 7000;

function shouldGenerateAiCommentary() {
  const now = Date.now();

  if (now - lastAiCommentaryAt < AI_COMMENTARY_INTERVAL) {
    return false;
  }

  lastAiCommentaryAt = now;
  return true;
}
async function generateCommentary(b: any) {
  let text = fallbackCommentary(b);
  try {
    const provider = process.env.AI_PROVIDER;
    const facts=JSON.stringify({batter:b.batter,bowler:b.bowler,runs:b.runs,extras:b.extras,extraType:b.extraType,totalRuns:b.totalRuns,isWicket:b.isWicket,wicketType:b.wicketType});
    if (provider === 'groq' && process.env.GROQ_API_KEY) {
      const r = await fetch('https://api.groq.com/openai/v1/chat/completions', {
        method: 'POST',
        signal: AbortSignal.timeout(8000),
        headers: {
          Authorization: `Bearer ${process.env.GROQ_API_KEY}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          model: 'openai/gpt-oss-20b',
          include_reasoning: false,
          reasoning_effort: 'low',
          max_completion_tokens: 100,
          messages: [
            {
              role: 'system',
              content: 'Write one short cricket commentary sentence. State only delivery facts in supplied JSON; do not invent events.'
            },
            { role: 'user', content: facts }
          ]
        })
      });
    
      if (r.ok) {
        const j: any = await r.json();
        const generated = j.choices?.[0]?.message?.content?.trim();
    
        if (generated) {
          text = generated;
          console.log('Groq commentary generated for ball', b.seq);
        } else {
          console.warn('Groq returned no commentary:', JSON.stringify(j).slice(0, 400));
        }
      } else {
        const errorBody = await r.text();
        console.warn('Groq commentary HTTP error:', r.status, errorBody.slice(0, 400));
      }
    }
    if(provider==='openrouter'&&process.env.OPENROUTER_API_KEY){const r=await fetch('https://openrouter.ai/api/v1/chat/completions',{method:'POST',signal:AbortSignal.timeout(3000),headers:{Authorization:`Bearer ${process.env.OPENROUTER_API_KEY}`,'Content-Type':'application/json','HTTP-Referer':process.env.CLIENT_ORIGIN||'http://localhost:5173','X-Title':'Krikbuzz Live'},body:JSON.stringify({model:'openai/gpt-4o-mini',temperature:0.2,max_tokens:60,messages:[{role:'system',content:'Write one short cricket commentary sentence. State only delivery facts in supplied JSON; no invented events.'},{role:'user',content:facts}]})});if(r.ok){const j:any=await r.json();text=j.choices?.[0]?.message?.content?.trim()||text;}}
    if (provider === 'gemini' && process.env.GEMINI_API_KEY) {
      const r = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash:generateContent?key=${process.env.GEMINI_API_KEY}`,
        {
          method: 'POST',
          signal: AbortSignal.timeout(8000),
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            contents: [{
              parts: [{
                text: `Write one short cricket commentary sentence. State only delivery facts; do not invent events. Data: ${facts}`
              }]
            }],
            generationConfig: {
              temperature: 0.2,
              maxOutputTokens: 60
            }
          })
        }
      );
    
      if (r.ok) {
        const j: any = await r.json();
        const generated = j.candidates?.[0]?.content?.parts?.[0]?.text?.trim();
    
        if (generated) {
          text = generated;
          console.log('Gemini commentary generated for ball', b.seq);
        } else {
          console.warn('Gemini returned no commentary:', JSON.stringify(j).slice(0, 400));
        }
      } else {
        const errorBody = await r.text();
        console.warn('Gemini HTTP error:', r.status, errorBody.slice(0, 400));
      }
    }
  } catch (e) { console.warn('commentary provider failed; fallback used', e instanceof Error ? e.message : e); }
  if(text.length>220||/\b\d+(?:\.\d+)?\s*(?:runs?|wickets?)\b/i.test(text)&&!String(text).includes(String(b.totalRuns)))text=fallbackCommentary(b);
  try { await prisma.commentary.create({data:{matchId:b.matchId,ballSeq:b.seq,text,status:'READY'}}); await prisma.ball.update({where:{matchId_seq:{matchId:b.matchId,seq:b.seq}},data:{commentaryStatus:'READY'}}); io.to(`match:${b.matchId}`).emit('commentary',{type:'commentary',seq:b.seq,text}); } catch(e) { console.error('commentary persistence failed',e); }
}

app.get('/api/health', (_req,res)=>res.json({status:'ok'}));
app.post('/api/auth/signup', asyncRoute(async(req,res)=>{const v=z.object({email:z.string().email().max(254),password:z.string().min(8).max(100),name:z.string().trim().min(1).max(80)}).parse(req.body); const passwordHash=await bcrypt.hash(v.password,12); const user=await prisma.user.create({data:{name:v.name,email:v.email.toLowerCase(),passwordHash,role:'FAN'}}); const token=jwt.sign({id:user.id,name:user.name,email:user.email,role:user.role},JWT_SECRET,{expiresIn:'7d'});res.status(201).json({token,user:{id:user.id,name:user.name,email:user.email,role:user.role}});}));
app.post('/api/auth/login',asyncRoute(async(req,res)=>{const v=z.object({email:z.string().email(),password:z.string().min(1)}).parse(req.body);const user=await prisma.user.findUnique({where:{email:v.email.toLowerCase()}});if(!user||!await bcrypt.compare(v.password,user.passwordHash))return res.status(401).json({error:'Invalid email or password'});const token=jwt.sign({id:user.id,name:user.name,email:user.email,role:user.role},JWT_SECRET,{expiresIn:'7d'});res.json({token,user:{id:user.id,name:user.name,email:user.email,role:user.role}});}));
app.get('/api/matches',asyncRoute(async(_req,res)=>{const matches=await prisma.match.findMany({orderBy:{createdAt:'asc'}});res.json(await Promise.all(matches.map(async m=>await scorecard(m.id))))}));
app.get('/api/matches/:id/balls',asyncRoute(async(req,res)=>{const matchId=paramId(req);const since=z.coerce.number().int().nonnegative().default(0).parse(req.query.since);const limit=Math.min(1000,z.coerce.number().int().positive().default(500).parse(req.query.limit));const balls=await prisma.ball.findMany({where:{matchId,seq:{gt:since}},orderBy:{seq:'asc'},take:limit+1,include:{commentary:true}});const more=balls.length>limit;const page=balls.slice(0,limit);const events=await Promise.all(page.map(async b=>ballWire(b,await scoreAt(matchId,b.seq))));res.json({balls:events,nextSince:more?page[page.length-1].seq:null,hasMore:more});}));
app.post('/api/matches/:id/predictions',auth,asyncRoute(async(req,res)=>{const u=userOf(req);const v=z.object({innings:z.number().int().positive(),over:z.number().int().positive(),bucket:z.enum(['0-5','6-10','11+'])}).parse(req.body);const matchId=paramId(req);try{const p=await prisma.$transaction(async tx=>{const m=await tx.match.findUnique({where:{id:matchId}});if(!m)throw Object.assign(new Error('Match not found'),{statusCode:404});const nextOver=m.legalBalls===0?1:Math.floor((m.legalBalls-1)/6)+2;if(v.innings!==m.currentInnings||v.over!==nextOver)throw Object.assign(new Error('Predictions for this over are locked'),{statusCode:409});return tx.prediction.create({data:{userId:u.id,matchId,innings:v.innings,overNumber:v.over-1,bucket:v.bucket}});},{isolationLevel:Prisma.TransactionIsolationLevel.Serializable});res.status(201).json(p);}catch(e){if(e instanceof Prisma.PrismaClientKnownRequestError&&e.code==='P2002')return res.status(409).json({error:'Prediction already submitted'});if(e instanceof Error&&'statusCode'in e)return res.status((e as any).statusCode).json({error:e.message});throw e;}}));
app.get('/api/matches/:id/leaderboard',asyncRoute(async(req,res)=>{const matchId=paramId(req);const rows=await prisma.prediction.groupBy({by:['userId'],where:{matchId},_sum:{points:true},_count:{_all:true}});const exact=await prisma.prediction.groupBy({by:['userId'],where:{matchId,points:10},_count:{_all:true}});const users=await prisma.user.findMany({where:{id:{in:rows.map(r=>r.userId)}},select:{id:true,name:true}});const result=rows.map(r=>({user:users.find(u=>u.id===r.userId),points:r._sum?.points??0,totalPredictions:typeof r._count==='number'?r._count:r._count._all??0,correctPredictions:exact.find(x=>x.userId===r.userId)?(typeof exact.find(x=>x.userId===r.userId)!._count==='number'?exact.find(x=>x.userId===r.userId)!._count:(exact.find(x=>x.userId===r.userId)!._count as any)._all):0})).sort((a,b)=>b.points-a.points);res.json(result.map((r,i)=>({rank:i+1,...r})));}));
app.get('/api/matches/:id/chat',auth,asyncRoute(async(req,res)=>{const limit=Math.min(100,z.coerce.number().int().positive().default(50).parse(req.query.limit));const messages=await prisma.chatMessage.findMany({where:{matchId:paramId(req)},include:{user:{select:{id:true,name:true}}},orderBy:{createdAt:'desc'},take:limit});res.json({messages:messages.reverse()});}));
const abusive=/(\b(kill you|racial slur|go die|rape you)\b)/i;
const localChatWindows=new Map<string,number[]>();
async function moderateChat(text:string){if(abusive.test(text))return false;try{const provider=process.env.AI_PROVIDER;let result='ALLOW';if(provider==='groq'&&process.env.GROQ_API_KEY){const r=await fetch('https://api.groq.com/openai/v1/chat/completions',{method:'POST',signal:AbortSignal.timeout(3000),headers:{Authorization:`Bearer ${process.env.GROQ_API_KEY}`,'Content-Type':'application/json'},body:JSON.stringify({model:'llama-guard-3-8b',temperature:0,max_tokens:5,messages:[{role:'user',content:`Classify as ALLOW or BLOCK. Block threats, targeted harassment, hate speech, explicit abuse. Ordinary sports criticism is ALLOW. Message: ${text}`}]} )});if(r.ok){const j:any=await r.json();result=j.choices?.[0]?.message?.content?.toUpperCase()||'ALLOW';}}
if(provider==='openrouter'&&process.env.OPENROUTER_API_KEY){const r=await fetch('https://openrouter.ai/api/v1/chat/completions',{method:'POST',signal:AbortSignal.timeout(3000),headers:{Authorization:`Bearer ${process.env.OPENROUTER_API_KEY}`,'Content-Type':'application/json'},body:JSON.stringify({model:'openai/gpt-4o-mini',temperature:0,max_tokens:5,messages:[{role:'user',content:`Classify as ALLOW or BLOCK. Block threats, targeted harassment, hate speech and explicit abuse. Ordinary cricket criticism is ALLOW. Message: ${text}`} ]})});if(r.ok){const j:any=await r.json();result=j.choices?.[0]?.message?.content?.toUpperCase()||'ALLOW';}}
if(provider==='gemini'&&process.env.GEMINI_API_KEY){const r=await fetch(`https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent?key=${process.env.GEMINI_API_KEY}`,{method:'POST',signal:AbortSignal.timeout(3000),headers:{'Content-Type':'application/json'},body:JSON.stringify({contents:[{parts:[{text:`Reply only ALLOW or BLOCK. Block threats, targeted harassment, hate speech and explicit abuse; allow sports criticism. Message: ${text}`}]}],generationConfig:{temperature:0,maxOutputTokens:5}})});if(r.ok){const j:any=await r.json();result=j.candidates?.[0]?.content?.parts?.[0]?.text?.toUpperCase()||'ALLOW';}}
return !result.includes('BLOCK');}catch(e){console.warn('moderation provider failed; deterministic fallback used',e instanceof Error?e.message:e);return !abusive.test(text);}}
app.post('/api/matches/:id/chat',auth,asyncRoute(async(req,res)=>{const u=userOf(req);const text=z.string().trim().min(1).max(500).parse(req.body.text);if(!await moderateChat(text))return res.status(422).json({error:'Message rejected by moderation'});let allowed=true;try{const key=`chat:${u.id}:${Math.floor(Date.now()/10000)}`;const n=await redis.incr(key);if(n===1)await redis.expire(key,11);allowed=n<=5;}catch{const now=Date.now();const times=(localChatWindows.get(u.id)||[]).filter(t=>now-t<10000);allowed=times.length<5;if(allowed)times.push(now);localChatWindows.set(u.id,times);}if(!allowed)return res.status(429).json({error:'You are sending messages too quickly'});const message=await prisma.chatMessage.create({data:{matchId:paramId(req),userId:u.id,text,moderationStatus:'APPROVED'}});const wire={...message,user:{id:u.id,name:u.name}};io.to(`match:${paramId(req)}`).emit('chat',wire);res.status(201).json(wire);}));
app.post('/api/matches/:id/ask',auth,asyncRoute(async(req,res)=>{const question=z.string().trim().min(3).max(500).parse(req.body.question);const m=await prisma.match.findUnique({where:{id:paramId(req)}});if(!m)return res.status(404).json({error:'Match not found'});let answer="I don't have enough match data to answer that yet.";const balls=await prisma.ball.findMany({where:{matchId:m.id,innings:m.currentInnings},orderBy:{seq:'asc'}});const lower=question.toLowerCase();if(/wicket/.test(lower))answer=`${balls.filter(b=>b.isWicket).length} wickets have fallen in innings ${m.currentInnings}.`;else if(/run rate/.test(lower)){const legal=balls.filter(b=>b.isLegal).length;const runs=balls.reduce((s,b)=>s+b.totalRuns,0);answer=`The current run rate is ${legal?(runs*6/legal).toFixed(2):'0.00'}.`;}else if(/top scorer/.test(lower)){const sums=new Map<string,number>();balls.forEach(b=>sums.set(b.batter,(sums.get(b.batter)||0)+b.runs));const top=[...sums].sort((a,b)=>b[1]-a[1])[0];if(top)answer=`${top[0]} is the top scorer with ${top[1]} batter runs.`;}else if(/last over/.test(lower)){const maxOver=Math.max(0,...balls.map(b=>b.overNumber));const overRuns=balls.filter(b=>b.overNumber===maxOver).reduce((s,b)=>s+b.totalRuns,0);answer=`Over ${maxOver+1} has ${overRuns} runs so far.`;}else if(/last delivery|last ball/.test(lower)){const b=balls.at(-1);if(b)answer=`${b.bowler} bowled the last delivery to ${b.batter}.`;}else if(/boundar/.test(lower)){answer=`${balls.filter(b=>b.runs===4||b.runs===6).length} boundaries have been hit in this innings.`;}else if(/score|runs/.test(lower))answer=`${m.battingTeam} are ${balls.reduce((s,b)=>s+b.totalRuns,0)}/${balls.filter(b=>b.isWicket).length} after ${overText(balls.filter(b=>b.isLegal).length)} overs.`;res.json({answer});}));
app.post('/api/matches/:id/simulate',auth,admin,asyncRoute(async(req,res)=>{const action=z.enum(['start','pause','step']).parse(req.body.action);await redis.set(`sim:${paramId(req)}:control`,action);res.json({status:action});}));

io.use((socket,next)=>{const token=socket.handshake.auth?.token||socket.handshake.query.token;try{socket.data.user=token?jwt.verify(String(token),JWT_SECRET):null;next();}catch{next(new Error('Unauthorized'));}});
io.on('connection',async socket=>{const matchId=String(socket.handshake.query.matchId||'demo');const since=Math.max(0,Number(socket.handshake.query.since||0));if(!Number.isSafeInteger(since)){socket.disconnect(true);return;}await socket.join(`match:${matchId}`);const state={last:since,replaying:true,buffer:[] as any[]};
  try{let cursor=since;while(true){const high=await prisma.ball.aggregate({where:{matchId},_max:{seq:true}});const watermark=high._max.seq??0;let rows=await prisma.ball.findMany({where:{matchId,seq:{gt:cursor,lte:watermark}},orderBy:{seq:'asc'},take:500,include:{commentary:true}});for(const b of rows){if(b.seq>state.last){socket.emit('ball',ballWire(b,await scoreAt(matchId,b.seq)));if(b.commentary)socket.emit('commentary',{type:'commentary',seq:b.seq,text:b.commentary.text});state.last=b.seq;}}if(watermark<=cursor||rows.length<500)break;cursor=state.last;}
    state.buffer.sort((a,b)=>a.seq-b.seq);for(const b of state.buffer)if(b.seq>state.last){socket.emit('ball',b);state.last=b.seq;}state.buffer=[];state.replaying=false;
  }catch(e){console.error('socket replay failed',e);socket.emit('sync_error',{message:'Use ball history endpoint to recover'});}
  socket.on('disconnect',()=>undefined);
});
async function scoreAt(matchId:string,seq:number){const b=await prisma.ball.findUnique({where:{matchId_seq:{matchId,seq}}});if(!b)return {totalRuns:0,totalWickets:0,overs:'0.0',runRate:0};const agg=await prisma.ball.aggregate({where:{matchId,innings:b.innings,seq:{lte:seq}},_sum:{totalRuns:true}});const legal=await prisma.ball.count({where:{matchId,innings:b.innings,isLegal:true,seq:{lte:seq}}});const wickets=await prisma.ball.count({where:{matchId,innings:b.innings,isWicket:true,seq:{lte:seq}}});return {totalRuns:agg._sum.totalRuns??0,totalWickets:wickets,overs:overText(legal),runRate:legal?Number(((agg._sum.totalRuns??0)*6/legal).toFixed(2)):0};}

async function seedDemo(){const existing=await prisma.match.findUnique({where:{id:'demo'}});if(!existing)await prisma.match.create({data:{id:'demo',name:'Krikbuzz Live · Demo T20',battingTeam:'Mumbai Mariners',bowlingTeam:'Chennai Kings'}});else if(existing.status==='COMPLETE')await prisma.match.update({where:{id:'demo'},data:{status:'LIVE',currentInnings:existing.currentInnings+1,battingTeam:'Mumbai Mariners',bowlingTeam:'Chennai Kings',totalRuns:0,totalWickets:0,legalBalls:0,currentOver:0,target:null}});}
const batters=['A. Sharma','R. Iyer','K. Patel','S. Khan','V. Rao','M. Das','N. Shah','P. Roy','H. Desai','L. Mehta','C. Jain'];const bowlers=['J. Singh','D. Kumar','A. Ali','T. Nair'];
async function deliver(){const m=await prisma.match.findUnique({where:{id:'demo'}});if(!m||m.status==='COMPLETE')return;const roll=Math.random();let kind:'run'|'wide'|'no-ball'|'bye'|'leg-bye'='run';let runs=0;let extras=0;let wicket=false;if(roll<.035){kind='wide';extras=1;}else if(roll<.065){kind='no-ball';extras=1;runs=Math.random()<.5?0:1;}else if(roll<.085){kind='bye';extras=1+Math.floor(Math.random()*2);}else if(roll<.10){kind='leg-bye';extras=1;}else if(roll<.145){wicket=true;}else{const hit=Math.random();runs=hit<.28?0:hit<.62?1:hit<.76?2:hit<.80?3:hit<.94?4:6;}const isLegal=isLegalDelivery(kind);const ball=await prisma.$transaction(async tx=>{const current=await tx.match.findUniqueOrThrow({where:{id:'demo'}});const currentLegal=await tx.ball.count({where:{matchId:'demo',innings:current.currentInnings,isLegal:true}});const currentSeq=(await tx.ball.aggregate({where:{matchId:'demo'},_max:{seq:true}}))._max.seq??0;const prior=await tx.ball.findMany({where:{matchId:'demo',innings:current.currentInnings},orderBy:{seq:'asc'},select:{runs:true,extras:true,extraType:true,isWicket:true,isLegal:true}});const outBatter=batters[nextBatterIndex(prior,batters.length)];const bowler=bowlers[Math.floor(currentLegal/6)%bowlers.length];const b=await tx.ball.create({data:{matchId:'demo',seq:currentSeq+1,innings:current.currentInnings,overNumber:Math.floor(currentLegal/6),ballNumber:currentLegal%6+1,batter:outBatter,bowler,runs,extras,extraType:kind==='run'?null:kind,totalRuns:runs+extras,isWicket:wicket,wicketType:wicket?'caught':null,isLegal,commentaryStatus:'PENDING'}});const nextLegal=currentLegal+(isLegal?1:0);const nextRuns=current.totalRuns+runs+extras;const nextWickets=current.totalWickets+(wicket?1:0);const inningsDone=nextLegal>=120||nextWickets>=10;await tx.match.update({where:{id:'demo'},data:inningsDone&&current.currentInnings%2===1?{currentInnings:current.currentInnings+1,battingTeam:current.bowlingTeam,bowlingTeam:current.battingTeam,target:nextRuns+1,totalRuns:0,totalWickets:0,legalBalls:0,currentOver:0}:{...(inningsDone?{status:'COMPLETE' as const}:{totalRuns:nextRuns,totalWickets:nextWickets,legalBalls:nextLegal,currentOver:Math.floor(nextLegal/6)})}});if(isLegal&&nextLegal>0&&nextLegal%6===0){const overNumber=Math.floor(nextLegal/6)-1;const actual=(await tx.ball.aggregate({where:{matchId:'demo',innings:current.currentInnings,overNumber},_sum:{totalRuns:true}}))._sum.totalRuns??0;const pending=await tx.prediction.findMany({where:{matchId:'demo',innings:current.currentInnings,overNumber,scoredAt:null}});for(const p of pending)await tx.prediction.updateMany({where:{id:p.id,scoredAt:null},data:{points:predictionPoints(p.bucket as any,actual),scoredAt:new Date()}});}return b;},{isolationLevel:Prisma.TransactionIsolationLevel.Serializable});const liveScore=await scoreAt(ball.matchId,ball.seq);io.to('match:demo').emit('ball',ballWire(ball,liveScore));generateCommentary(ball).catch(e=>console.error('AI job failed',e));}
const leaderToken=crypto.randomUUID();let running=false;async function acquireLeader(){if(!redisReady)return true;const value=await redis.eval("if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('pexpire', KEYS[1], 8000) else return redis.call('set', KEYS[1], ARGV[1], 'PX', 8000, 'NX') end",1,'sim:demo:leader',leaderToken);return value==='OK'||value===1;}
async function simulationLoop(){if(running)return;running=true;while(true){try{if(await acquireLeader()){const ctl=redisReady?await redis.get('sim:demo:control'):null;if(ctl!=='pause'){const match=await prisma.match.findUnique({where:{id:'demo'}});if(match?.status==='COMPLETE')await prisma.match.update({where:{id:'demo'},data:{status:'LIVE',currentInnings:match.currentInnings+1,battingTeam:'Mumbai Mariners',bowlingTeam:'Chennai Kings',totalRuns:0,totalWickets:0,legalBalls:0,currentOver:0,target:null}});await deliver();if(ctl==='step')await redis.set('sim:demo:control','pause');}}}catch(e){console.error('simulator delivery failed',e);}await new Promise(r=>setTimeout(r,2500));}}
async function start(){try{await redis.connect();redisReady=true;io.adapter(createAdapter(redis.duplicate(),redis.duplicate()));}catch(e){console.warn('Redis unavailable; single-node socket mode active',e);}await seedDemo();const port=Number(process.env.PORT||4000);server.listen(port,()=>console.log(`Krikbuzz API listening on ${port}`));void simulationLoop();}
app.use((err:any,_req:express.Request,res:express.Response,_next:express.NextFunction)=>{if(err instanceof z.ZodError)return res.status(400).json({error:'Invalid request',details:err.issues.map(i=>({path:i.path,message:i.message}))});if(err instanceof Prisma.PrismaClientKnownRequestError&&err.code==='P2002')return res.status(409).json({error:'Already exists'});console.error('request failed',err);res.status(500).json({error:'Internal server error'});});
async function shutdown(){console.log('Shutting down');io.close();server.close();await prisma.$disconnect();try{await redis.quit();}catch{}process.exit(0);}process.on('SIGTERM',shutdown);process.on('SIGINT',shutdown);
if(process.env.NODE_ENV!=='test')void start();
