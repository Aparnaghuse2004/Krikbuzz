import { create } from 'zustand';
export type BallEvent = {type:'ball';seq:number;matchId:string;innings:number;overNumber:number;ballNumber:number;runs:number;extras:number;totalRuns:number;isWicket:boolean;isLegal:boolean;batter:string;bowler:string;commentary?:string;score:{runs:number;wickets:number;overs:string;runRate:number};timestamp:string};
export type Commentary = {type:'commentary';seq:number;text:string};
type State = {score:BallEvent['score']|null;balls:BallEvent[];commentary:Record<number,string>;seq:number;connected:boolean;apply:(b:BallEvent)=>boolean;setConnected:(v:boolean)=>void;setHistory:(bs:BallEvent[])=>void;setCommentary:(c:Commentary)=>void};
export const useLiveStore=create<State>((set,get)=>({score:null,balls:[],commentary:{},seq:Number(localStorage.getItem('krikbuzz:demo:seq')||0),connected:false,
 apply:(b)=>{const s=get();if(b.seq<=s.seq)return false;if(b.seq!==s.seq+1)return false;const balls=[...s.balls,b].slice(-30);localStorage.setItem(`krikbuzz:${b.matchId}:seq`,String(b.seq));set({balls,score:b.score,seq:b.seq,commentary:b.commentary?{...s.commentary,[b.seq]:b.commentary}:s.commentary});return true;},
 setConnected:(connected)=>set({connected}),setHistory:(bs)=>{const sorted=[...bs].sort((a,b)=>a.seq-b.seq);for(const b of sorted)get().apply(b);},setCommentary:(c)=>set(s=>({commentary:{...s.commentary,[c.seq]:c.text}}))}));
