import { offlineAntigravity } from "../test/helpers.mjs";
import{mkdir,readFile,writeFile}from'node:fs/promises';
import path from'node:path';import assert from'node:assert/strict';import{createInterface}from'node:readline';import{setTimeout as delay}from'node:timers/promises';
import{CodexRpc}from'../src/rpc.mjs';import{CodexHookDesktop,codexHookPrefix}from'../src/codex-hooks.mjs';import{ClaudeDesktop}from'../src/claude.mjs';import{serve}from'../src/server.mjs';
const dir=path.resolve('.cache/codex-regression-'+Date.now());await mkdir(dir,{recursive:true});
process.env.QUOTA_SNOOZE_CONTROL_FILE=path.join(dir,'data','codex','hook-control.json');
const native=new CodexRpc();let app;let events=[];let seenStop=false;
const quota={five:{remaining:5,resetsAt:Date.now()/1000+18000},weekly:{remaining:90,resetsAt:Date.now()/1000+604800},accountId:'isolated-native-test',allowed:true};
const adapter=new CodexHookDesktop({rpc:native,quotas:async()=>({...structuredClone(quota),checkedAt:Date.now()}),close(){native.close()}});
const original=adapter.observe.bind(adapter);adapter.observe=async event=>{
 if(event.event==='Stop'&&!seenStop){seenStop=true;quota.five.remaining=5;adapter.quotaReader.state.nextAttempt=0;}
 return original(event);
};
async function until(check,label,seconds=45){for(let i=0;i<seconds*4;i++){if(await check())return;await delay(250);}throw Error('Timeout: '+label+' '+JSON.stringify({error:app?.engine.error,paused:app?.engine.view().paused.map(p=>({phase:p.phase,error:p.error})),methods:events.filter(e=>e.method).map(e=>e.method).slice(-8)}));}
try{
 await native.connect();console.log('Installed binary: '+native.binary);
 createInterface({input:native.child.stdout}).on('line',line=>{try{events.push(JSON.parse(line))}catch{}});
 const models=await native.call('model/list',{});const model=models.data.find(m=>m.isDefault)??models.data[0];console.log('Model: '+model.id);
 const result=await native.call('thread/start',{cwd:dir,model:model.id,approvalPolicy:'never',sandbox:'read-only'});const id=result.thread.id;
 // This CLI-owned test is registered only with the isolated test adapter. It is
 // intentionally not passed off as a Desktop-owned conversation in production.
 adapter.sessions.set(id,{id:codexHookPrefix+id,cliSessionId:id,title:'Isolated native hook regression'});
 app=await serve({port:0,antigravity:offlineAntigravity(),dataDir:path.join(dir,'data'),desktop:adapter,claude:new ClaudeDesktop({sessions:async()=>[],quota:async()=>{throw Error('unused')}})});
 await app.engine.enable(true);
 await native.call('turn/start',{threadId:id,input:[{type:'text',text:'Reply with exactly QUOTA_SNOOZE_NATIVE_COMPLETE. Do not call any tools.'}],effort:'low'});
 await until(()=>app.engine.view().paused.some(p=>p.phase==='paused'),'prompt hold');console.log('PASS: real UserPromptSubmit hook acknowledged; turn held before the model.');
 assert.equal(events.some(e=>e.method==='turn/completed'),false);
 quota.five={remaining:90,resetsAt:quota.five.resetsAt+18000};adapter.quotaReader.state.nextAttempt=0;await app.engine.tick();
 await until(()=>seenStop&&app.engine.view().paused.some(p=>p.phase==='paused'),'Stop hold',90);console.log('PASS: real Stop hook held the native turn at completion.');
 await delay(3500);assert.equal(events.some(e=>e.method==='turn/completed'),false,'Native turn completed while Stop hook was held');
 quota.five={remaining:95,resetsAt:quota.five.resetsAt+18000};adapter.quotaReader.state.nextAttempt=0;await app.engine.tick();
 await until(()=>events.some(e=>e.method==='turn/completed'),'completion after quota renewal');await app.engine.tick();
 assert.equal(app.engine.view().paused.length,0);const complete=events.find(e=>e.method==='turn/completed');assert.equal(complete.params.turn.status,'completed');
 console.log('PASS: same native turn completed after both quota renewals; no continuation message was sent.');
 console.log(JSON.stringify({threadId:id,promptsSent:1,continuationMessages:0,stopHeldMs:3500}));
}catch(error){console.error(error.message);process.exitCode=1;}finally{if(app){const control=process.env.QUOTA_SNOOZE_CONTROL_FILE;const saved=JSON.parse(await readFile(control,'utf8'));await writeFile(control,JSON.stringify({...saved,stopped:true}));await app.close();}else native.close();}
