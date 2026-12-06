// `ruflo.teamSnapshot.read`, the phone's Teams & swarm screen. The reader below is the RuPro
// desktop's (cognitum-one/ruflo-ui overlays/ruflo/runtime/ruflo-team-snapshot-reader.mjs at
// 8bbe93d73), unchanged, so both hosts send the phone the same shape.
//
// Read-only snapshot of who is working in a workspace: Claude Code agent teams
// (~/.claude/teams, ~/.claude/tasks) and ruflo swarm / hive-mind / tasks / claims
// (<worktree>/.claude-flow). Every value is copied field by field from an
// allowlist, never spread, so tokens (hive-mind `hiveToken`), member prompts and
// claim context never leave the host. Files are size-capped, symlinks refused.
import {createHash} from 'node:crypto';
import {closeSync,fstatSync,lstatSync,openSync,readSync,readdirSync} from 'node:fs';
import {homedir} from 'node:os';
import {basename,join} from 'node:path';
import {RpcError} from './rpc.mjs';

export const LIMITS=Object.freeze({teams:6,members:24,messages:40,inboxes:64,teamTasks:60,swarms:5,agents:30,tasks:30,claims:30,file:512*1024,text:280});
const NAME=/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const DONE_SWARM=new Set(['terminated','stopped','completed','failed','shutdown']);
const OPEN_TASK=new Set(['pending','in_progress','in-progress','running','assigned','blocked','queued']);
const OPEN_CLAIM=new Set(['active','paused','blocked','review','handoff-pending']);
const DAY=86_400_000,FORTNIGHT=14*DAY;

function clip(value,max=LIMITS.text){
  if(typeof value!=='string')return null;
  const text=value.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g,'').replace(/\s+/g,' ').trim();
  return text?(text.length>max?text.slice(0,max-1)+'…':text):null;
}
function id(value){return typeof value==='string'&&value.length<=200?clip(value,200):null}
function num(value){return typeof value==='number'&&Number.isFinite(value)?value:null}
function time(value){
  if(typeof value==='number'&&Number.isFinite(value))return value;
  if(typeof value==='string'){const t=Date.parse(value);return Number.isFinite(t)?t:null}
  return null;
}
/** Regular file, not a symlink, under the size cap; otherwise null. */
function readJson(path){
  try{
    const stat=lstatSync(path);
    if(!stat.isFile()||stat.size>LIMITS.file)return null;
    const fd=openSync(path,'r');
    try{
      const size=fstatSync(fd).size;if(size>LIMITS.file)return null;
      const buffer=Buffer.alloc(size);let read=0;
      while(read<size){const n=readSync(fd,buffer,read,size-read,read);if(n<=0)break;read+=n}
      return {value:JSON.parse(buffer.subarray(0,read).toString('utf8')),mtime:stat.mtimeMs};
    }finally{closeSync(fd)}
  }catch{return null}
}
function listDir(path,limit){
  try{
    const stat=lstatSync(path);if(!stat.isDirectory())return [];
    return readdirSync(path,{withFileTypes:true}).filter(e=>!e.isSymbolicLink()).slice(0,limit*4);
  }catch{return []}
}
function inside(path,root){return path===root||path.startsWith(root.endsWith('/')?root:root+'/')}

/** Message text is often JSON inside JSON ({type:'idle_notification',summary,...}). */
function message(raw,inbox){
  if(!raw||typeof raw!=='object')return null;
  let kind='message',summary=null;
  if(typeof raw.text==='string'){
    const text=raw.text.trim();
    if(text.startsWith('{')){
      try{const inner=JSON.parse(text);if(inner&&typeof inner==='object'){kind=id(inner.type)??'message';summary=clip(inner.summary)??clip(inner.result)??clip(inner.content)??clip(inner.reason)}}catch{summary=clip(text)}
    }else summary=clip(text);
  }
  if(kind==='message'&&typeof raw.type==='string')kind=id(raw.type)??kind;
  return {from:id(raw.from)??'unknown',to:inbox,at:time(raw.timestamp),kind,summary,read:raw.read===true};
}
function memberStatus(name,lead,messages){
  if(name===lead)return 'lead';
  const last=messages.filter(m=>m.from===name).sort((a,b)=>(b.at??0)-(a.at??0))[0];
  if(!last)return 'unknown';
  if(/shutdown|terminated|stopped/.test(last.kind))return 'stopped';
  if(last.kind==='idle_notification')return 'idle';
  return 'working';
}

function readTeam(home,name,config,mtime){
  const members=Array.isArray(config.members)?config.members.slice(0,LIMITS.members):[];
  const lead=id(members.find(m=>m?.agentId===config.leadAgentId)?.name)??'team-lead';
  const messages=[];
  for(const entry of listDir(join(home,'.claude','teams',name,'inboxes'),LIMITS.inboxes).slice(0,LIMITS.inboxes)){
    if(!entry.isFile()||!entry.name.endsWith('.json'))continue;
    const inbox=entry.name.slice(0,-5);if(!NAME.test(inbox))continue;
    const file=readJson(join(home,'.claude','teams',name,'inboxes',entry.name));
    if(!Array.isArray(file?.value))continue;
    for(const raw of file.value.slice(-LIMITS.messages)){const m=message(raw,inbox);if(m)messages.push(m)}
  }
  messages.sort((a,b)=>(b.at??0)-(a.at??0));
  const tasks=[];
  for(const entry of listDir(join(home,'.claude','tasks',name),LIMITS.teamTasks)){
    if(tasks.length>=LIMITS.teamTasks)break;
    if(!entry.isFile()||!entry.name.endsWith('.json'))continue;
    const task=readJson(join(home,'.claude','tasks',name,entry.name))?.value;
    if(!task||typeof task!=='object')continue;
    tasks.push({id:id(task.id)??entry.name.slice(0,-5),subject:clip(task.subject)??clip(task.description)??'Untitled task',status:id(task.status)??'unknown',owner:id(task.owner),blocked:Array.isArray(task.blockedBy)&&task.blockedBy.length>0});
  }
  return {
    source:'claude-team',name,createdAt:time(config.createdAt),updatedAt:Math.max(mtime,messages[0]?.at??0)||null,
    lead,leadCwd:typeof members[0]?.cwd==='string'?members[0].cwd:null,
    members:members.filter(m=>m&&typeof m==='object').map(m=>{
      const memberName=id(m.name)??'member';
      const recent=messages.find(x=>x.from===memberName);
      return {name:memberName,agentType:id(m.agentType),model:id(m.model),color:id(m.color),
        backend:memberName===lead?'lead':m.backendType==='tmux'||(typeof m.tmuxPaneId==='string'&&/^%\d+$/.test(m.tmuxPaneId))?'pane':'in-process',
        joinedAt:time(m.joinedAt),status:memberStatus(memberName,lead,messages),lastSummary:recent?.summary??null,lastActivityAt:recent?.at??null};
    }),
    messages:messages.slice(0,LIMITS.messages),tasks,
    memberCount:Array.isArray(config.members)?config.members.length:0,
  };
}

/** Claude Code agent teams whose lead works in one of `roots` (newest first). */
export function readClaudeTeams(home,roots){
  const base=join(home,'.claude','teams'),found=[];
  for(const entry of listDir(base,256)){
    if(!entry.isDirectory()||!NAME.test(entry.name))continue;
    const file=readJson(join(base,entry.name,'config.json'));
    const config=file?.value;if(!config||typeof config!=='object'||!Array.isArray(config.members))continue;
    const cwd=config.members.find(m=>m?.agentId===config.leadAgentId)?.cwd??config.members[0]?.cwd;
    if(typeof cwd!=='string')continue;
    const root=[...roots].sort((x,y)=>y.length-x.length).find(r=>inside(cwd,r));if(!root)continue;
    found.push({name:entry.name,config,mtime:file.mtime,root});
  }
  found.sort((a,b)=>b.mtime-a.mtime);
  return found.slice(0,LIMITS.teams).map(t=>({...readTeam(home,t.name,t.config,t.mtime),root:t.root}));
}

/** Live ruflo coordination state for one workspace; stale or finished entries are dropped. */
export function readRufloState(worktreePath,now=Date.now()){
  const dir=join(worktreePath,'.claude-flow');
  const swarmFile=readJson(join(dir,'swarm','swarm-state.json'))?.value;
  const swarms=[];
  if(swarmFile&&typeof swarmFile.swarms==='object'&&swarmFile.swarms)
    for(const s of Object.values(swarmFile.swarms)){
      if(!s||typeof s!=='object'||DONE_SWARM.has(s.status))continue;
      const updatedAt=time(s.updatedAt);
      swarms.push({source:'ruflo-swarm',id:id(s.swarmId)??'swarm',topology:id(s.topology),strategy:id(s.config?.strategy),status:id(s.status)??'unknown',
        maxAgents:num(s.maxAgents),agentCount:Array.isArray(s.agents)?s.agents.length:0,taskCount:Array.isArray(s.tasks)?s.tasks.length:0,
        consensus:id(s.config?.consensusMechanism),updatedAt,stale:updatedAt!==null&&now-updatedAt>DAY});
    }
  swarms.sort((a,b)=>(b.updatedAt??0)-(a.updatedAt??0));
  const h=readJson(join(dir,'hive-mind','state.json'))?.value;
  let hive=null;
  if(h&&typeof h==='object'&&h.initialized===true){
    const updatedAt=time(h.updatedAt);
    hive={source:'ruflo-hive',topology:id(h.topology),consensus:id(h.consensusStrategy),
      queen:h.queen&&typeof h.queen==='object'?{agentId:id(h.queen.agentId),term:num(h.queen.term)}:null,
      workerCount:Array.isArray(h.workers)?h.workers.length:0,pendingVotes:Array.isArray(h.consensus?.pending)?h.consensus.pending.length:0,
      decidedVotes:Array.isArray(h.consensus?.history)?h.consensus.history.length:0,updatedAt,stale:updatedAt!==null&&now-updatedAt>DAY};
  }
  const a=readJson(join(dir,'agents.json'))?.value;
  const agents=a&&typeof a.agents==='object'&&a.agents?Object.values(a.agents).filter(x=>x&&typeof x==='object'&&!DONE_SWARM.has(x.status)).slice(0,LIMITS.agents).map(x=>({
    id:id(x.agentId)??'agent',type:id(x.agentType),status:id(x.status)??'unknown',role:id(x.config?.hiveRole)??id(x.config?.role),domain:id(x.domain),health:num(x.health),taskCount:num(x.taskCount)})):[];
  const t=readJson(join(dir,'tasks','store.json'))?.value;
  const tasks=t&&typeof t.tasks==='object'&&t.tasks?Object.values(t.tasks).filter(x=>x&&typeof x==='object'&&OPEN_TASK.has(x.status)&&now-(time(x.startedAt)??time(x.createdAt)??0)<FORTNIGHT).sort((x,y)=>(time(y.createdAt)??0)-(time(x.createdAt)??0)).slice(0,LIMITS.tasks).map(x=>({
    source:'ruflo-task',id:id(x.taskId)??'task',type:id(x.type),status:id(x.status),priority:id(x.priority),description:clip(x.description,200),assignees:Array.isArray(x.assignedTo)?x.assignedTo.length:0,progress:num(x.progress)})):[];
  const c=readJson(join(dir,'claims','claims.json'))?.value;
  const claims=c&&typeof c.claims==='object'&&c.claims?Object.values(c.claims).filter(x=>x&&typeof x==='object'&&OPEN_CLAIM.has(x.status)&&now-(time(x.statusChangedAt)??time(x.claimedAt)??0)<FORTNIGHT).slice(0,LIMITS.claims).map(x=>({
    source:'ruflo-claim',issueId:id(x.issueId)??'claim',claimant:id(x.claimant?.agentId)??id(x.claimant?.userId)??'unknown',claimantType:id(x.claimant?.agentType)??id(x.claimant?.type),
    status:id(x.status),progress:num(x.progress),claimedAt:time(x.claimedAt)})):[];
  return {swarms:swarms.slice(0,LIMITS.swarms),hive,agents,tasks,claims};
}

function hasRuflo(state){return state.swarms.length>0||state.hive!==null||state.agents.length>0||state.tasks.length>0||state.claims.length>0}

/** One normalized model for the phone: per workspace, its Claude teams and ruflo state. */
export function readTeamSnapshot({home,worktrees,now=Date.now()}){
  const roots=worktrees.map(w=>w.path);
  const teams=readClaudeTeams(home,roots);
  const workspaces=[];
  for(const w of worktrees){
    const ruflo=readRufloState(w.path,now);
    const own=teams.filter(t=>t.root===w.path).map(({root,leadCwd,...team})=>team);
    if(!own.length&&!hasRuflo(ruflo))continue;
    workspaces.push({id:w.id,name:w.name,claudeTeams:own,ruflo});
  }
  workspaces.sort((x,y)=>Math.max(0,...y.claudeTeams.map(t=>t.updatedAt??0))-Math.max(0,...x.claudeTeams.map(t=>t.updatedAt??0)));
  return {generatedAt:now,workspaces:workspaces.slice(0,8)};
}

/**
 * The method, over the workspaces this host shares and nothing else: the phone sends no path,
 * and a team shows only when its lead works inside one of them. Worktree ids embed the absolute
 * path, so the phone gets a hash of it as the key, as the desktop does.
 * @param {{ projects: { worktreePs: Function }, home?: string }} deps
 */
export function createTeamSnapshotRead({ projects, home = homedir() }) {
  return {
    'ruflo.teamSnapshot.read': async () => {
      try {
        const rows = (await projects.worktreePs({})).worktrees;
        const worktrees = rows.filter((r) => typeof r.path === 'string' && r.path.startsWith('/')).map((r) => ({
          id: createHash('sha256').update(String(r.worktreeId)).digest('hex').slice(0, 16),
          name: basename(r.path) || 'Workspace',
          path: r.path,
        }));
        return readTeamSnapshot({ home, worktrees });
      } catch {
        throw new RpcError('invalid_argument', 'ruflo_team_snapshot_unavailable');
      }
    },
  };
}
