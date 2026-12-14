import { Parser, Lexer, Evaluator, data } from '@actions/expressions';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
const read = name => readFileSync('.github/workflows/'+name+'.yml','utf8').replaceAll('\r','');
// Use the workflow's actual job conditions with a simulated cancellation status.
const ci = read('ci');
function enabled(job, ctx, cancelled=false) {
  const block = ci.split('  '+job+':\n')[1].split('    runs-on:')[0];
  const condition = block.split('    if: ')[1].split('\n    #')[0].replace('>-','').trim()
    .replace('cancelled()', String(cancelled));
  const parsed = new Parser(new Lexer(condition).lex().tokens,['github','needs'],[]).parse();
  return new Evaluator(parsed,JSON.parse(JSON.stringify(ctx),data.reviver)).evaluate().coerceString() === 'true';
}
for (const [event_name,draft,want] of [
  ['pull_request',true,false], ['pull_request',false,true], ['workflow_dispatch',false,true],
]) {
  const ctx={github:{event_name,event:{pull_request:{draft}}}};
  assert.equal(enabled('changes',ctx),want);
}
for (const job of ['android','vitest','agent-access','browser']) {
  const ctx={needs:{changes:{result:'success',outputs:{android:'true',shared:'true',worker:'true',browser:'true'}}}};
  assert.equal(enabled(job,ctx),true);
  assert.equal(enabled(job,ctx,true),false);
  ctx.needs.changes.result='failure';
  assert.equal(enabled(job,ctx),false);
}
console.log('15 job gate cases passed');
const expr = read('ci').split('runs-on: &route >-')[1].split('}}')[0].split('${{')[1].trim();
const parsed = new Parser(new Lexer(expr).lex().tokens,['github','vars'],[]).parse();
const repo='example/test';
function route(value,head=repo,type='User',ref='feature',actor='owner',event_name='pull_request'){
  const ctx=JSON.parse(JSON.stringify({vars:{CI_RUNNER:value},github:{event_name,repository:repo,actor,head_ref:ref,
    event:{pull_request:{head:{repo:{full_name:head}},user:{type}}}}}),data.reviver);
  return JSON.parse(JSON.stringify(new Evaluator(parsed,ctx).evaluate(),data.replacer));
}
for(const v of [undefined,'','hosted','HOSTED']) assert.deepEqual(route(v),['ubuntu-24.04']);
const local='wsl-fallback', labels=['self-hosted','linux','x64',local];
for(const v of [local,'WSL-FALLBACK']) assert.deepEqual(route(v),labels);
assert.deepEqual(route(local,repo,'User','','owner','workflow_dispatch'),labels);
for(const args of [['other'],[' hosted'],[local,'fork/x'],[local,repo,'Bot'],[local,repo,'User','dependabot/npm'],[local,repo,'User','renovate/a'],[local,repo,'User','a','app[bot]']]){
  assert.throws(()=>route(...args),/JSON|Unexpected token/i);
}
console.log('14 assignment cases passed');
const phone=read('phone-preview');
assert.equal(phone.match(/runs-on: ubuntu-24.04/g).length,2);
assert.match(phone,/-f event=pull_request -f head_sha="\$COMMIT"/);
const filters=[...phone.matchAll(/jq -[a-z]+[^'\n]*'([\s\S]*?)' <<</g)].map(m=>m[1]);
const jq=(n,input,...args)=>execFileSync('jq',[...args,filters[n]],{input:JSON.stringify(input),encoding:'utf8'}).trim();
const pr={state:'open',draft:false,base:{ref:'main'},head:{sha:'abc',repo:{full_name:repo}}};
const valid=p=>jq(0,p,'--arg','sha','abc','--arg','repo',repo);
assert.equal(valid(pr),'true');
assert.equal(valid({...pr,draft:true}),'false');
assert.equal(valid({...pr,head:{...pr.head,sha:'old'}}),'false');
const run={id:1,head_sha:'abc',conclusion:'success',pull_requests:[{number:42}]};
const ids=r=>jq(1,{workflow_runs:[r]},'--arg','sha','abc','--argjson','pr','42');
assert.equal(ids(run),'1');
for(const change of [{head_sha:'old'},{conclusion:'cancelled'},{pull_requests:[{number:43}]}]) assert.equal(ids({...run,...change}),'');
const jobs=['android','agent-access'].map(name=>({name,status:'completed',conclusion:'success'}));
assert.equal(jq(2,{jobs},'-s'),'true');
for (const conclusion of ['skipped','cancelled','failure']) for (const i of [0,1]) {
  assert.equal(jq(2,{jobs:jobs.map((j,k)=>i===k?{...j,conclusion}:j)},'-s'),'false');
}
console.log('14 preview filter cases passed');
