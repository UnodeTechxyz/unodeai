const fs=require('node:fs');
const path=require('node:path');
const {spawn}=require('node:child_process');
const readline=require('node:readline');
const [controlFile, ...args]=process.argv.slice(2);
const control=JSON.parse(fs.readFileSync(controlFile,'utf8'));
const log=(event)=>fs.appendFileSync(control.log,event+'\n');
const settings=JSON.parse(fs.readFileSync(path.resolve(args[args.indexOf('--settings')+1]),'utf8'));
function hookResponse(event, body) {
  let command=settings.hooks[event][0].hooks[0].command;
  if(control.mode==='broken' && event==='SessionStart') command=command.replace(/\.(cmd|sh)"$/, '-missing.$1"');
  return new Promise(resolve=>{
    const windows=process.platform==='win32';
    const child=windows
      // Measured on Claude CLI 2.1.335 (%CMDCMDLINE% inside the hook): cmd.exe /c "<wrapper path>".
      ? spawn('cmd.exe',['/c',command],{windowsVerbatimArguments:true,stdio:['pipe','pipe','pipe']})
      : spawn('/bin/sh',['-c',command],{stdio:['pipe','pipe','pipe']});
    let out='', stderr='';
    child.stdout.on('data',x=>out+=x);
    child.stderr.on('data',x=>stderr+=x);
    child.stdin.on('error',()=>{});
    child.on('error',()=>resolve({ code: -1, out, stderr }));
    child.on('close',code=>resolve({ code, out, stderr }));
    child.stdin.end(JSON.stringify(body));
  });
}
async function hook(event, body) {
  const { code, out } = await hookResponse(event, body);
  return code === 0 && (event === 'SessionStart' || JSON.parse(out).hookSpecificOutput.permissionDecision === 'allow');
}
const send=(type,content,extra={})=>process.stdout.write(JSON.stringify({type,parent_tool_use_id:null,...extra,message:{content}})+'\n');
// Measured init shape: the tool list and the CLI version (version null omits it).
const init=(tools,version='2.1.335')=>process.stdout.write(JSON.stringify({type:'system',subtype:'init',...(tools?{tools}:{}),...(version===null?{}:{claude_code_version:version})})+'\n');
const use=(id)=>({type:'tool_use',id,name:'Read',input:{file_path:'fixture.txt'}});
const result=(id)=>({type:'tool_result',tool_use_id:id,content:'fixture'});
async function start(){
  if(control.mode==='exit') process.exit(0);
  // An init the CLI prints before SessionStart (control.preInit: its tool list).
  if(control.preInit) init(control.preInit);
  if(control.mode!=='silent') {
    await hook('SessionStart',{hook_event_name:'SessionStart', ...(control.mode === 'contract' ? { session_id: control.sessionId } : {})});
    log('session-hook-ended');
  }
  if (control.mode === 'native') {
    const dictionaryPath = control.dictionary || path.join(path.dirname(controlFile), 'native.json');
    const dictionary = fs.existsSync(dictionaryPath) ? JSON.parse(fs.readFileSync(dictionaryPath, 'utf8')) : {};
    const resume = args.indexOf('--resume');
    const sessionId = resume < 0 ? '74db4531-fd99-4cc2-b426-52b8a4bf5c61' : args[resume + 1];
    const model = args[args.indexOf('--model') + 1];
    log(JSON.stringify({ argv: args, sessionId, model }));
    if (resume >= 0 && (!Object.hasOwn(dictionary, sessionId) || args.includes('--continue') || args.includes('--fork-session'))) process.exit(3);
    if (!args.includes('-p') || args[args.indexOf('--input-format') + 1] !== 'stream-json' || args[args.indexOf('--output-format') + 1] !== 'stream-json') process.exit(4);
    dictionary[sessionId] ??= [];
    const output = event => process.stdout.write(JSON.stringify(event) + '\n');
    const nativeInit = () => output({ type: 'system', subtype: 'init', session_id: sessionId, model, tools: ['Read'], claude_code_version: '2.1.335' });
    if (control.initBeforeInput) nativeInit();
    readline.createInterface({ input: process.stdin }).on('line', line => {
      const packet = JSON.parse(line);
      log(JSON.stringify({ inputUuid: packet.uuid, sessionId }));
      if (!control.initBeforeInput) nativeInit();
      const prior = dictionary[sessionId].at(-1);
      dictionary[sessionId].push(packet.message.content);
      fs.writeFileSync(dictionaryPath, JSON.stringify(dictionary));
      output({ type: 'user', uuid: packet.uuid, isReplay: true, message: packet.message });
      output({ type: 'assistant', message: { content: [{ type: 'text', text: prior || 'first' }] } });
      output({ type: 'result', subtype: 'success', result: prior || 'first' });
    });
    setInterval(() => {}, 1000);
    return;
  }
  const reader=readline.createInterface({input:process.stdin});
  reader.on('line',async()=>{
    log('message');
    if (control.mode === 'contract') {
      const { sessionId, cases, mcp } = control;
      const envelope = { session_id: sessionId };
      process.stdout.write(JSON.stringify({ type: 'system', subtype: 'init', ...envelope, claude_code_version: '2.1.354' }) + '\n');
      for (const entry of cases) {
        send('assistant', [{ type: 'tool_use', id: entry.id, name: entry.name, input: entry.input, caller: { type: 'direct' } }], envelope);
      }
      const results = await Promise.all(cases.map(async entry => {
        const { id, name, input, mode } = entry;
        const reply = await hookResponse('PreToolUse', { session_id: sessionId, tool_use_id: id, tool_name: name, tool_input: input });
        const allowed = reply.code === 0 && JSON.parse(reply.out).hookSpecificOutput.permissionDecision === 'allow';
        const permission = { decision: allowed ? 'accept' : 'reject', source: 'hook', reason_type: 'hook',
          ...(reply.code === 2 ? { hook_framing: { lead: `PreToolUse:${name} hook error: ` } } : {}) };
        log(JSON.stringify({ id, exit: reply.code, permission, stderr: reply.stderr }));
        if (allowed && name.startsWith('mcp__fixture__')) {
          const endpoint = new URL(mcp.url);
          if (endpoint.protocol !== 'http:' || endpoint.hostname !== '127.0.0.1' || endpoint.pathname !== '/mcp') throw new Error('invalid fixture endpoint');
          const response = await fetch(endpoint, { method: 'POST', redirect: 'error',
            headers: { Authorization: `Bearer ${mcp.token}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call',
              params: { name: name.slice('mcp__fixture__'.length), arguments: input, _meta: { 'claudecode/toolUseId': id } } }),
          });
          if (!response.ok || !(await response.json()).result) throw new Error('fixture MCP call failed');
        }
        if (allowed && !name.startsWith('mcp__')) log(`native-handler:${id}`);
        return { result: { type: 'tool_result', tool_use_id: id, ...(!allowed || mode === 'shell-error' ? { is_error: true } : {}),
          content: allowed ? entry.content ?? 'fixture success' : mode === 'connection' ? 'structured evidence only' : reply.stderr || 'policy denied' },
          meta: { id, permission_decision: permission } };
      }));
      send('user', results.map(entry => entry.result), { ...envelope, tool_result_meta: results.map(entry => entry.meta) });
      send('assistant', [{ type: 'text', text: 'The turn continued.' }], envelope);
      return;
    }
    if (control.mode === 'idle') return;
    if (control.mode === 'exit-after-message') { process.exit(0); return; }
    const id='toolu_fixture';
    if(control.mode==='scripted'){
      // Replays CLI output for calls the CLI answered itself (no hook), then attempts a normal gated call.
      // Steps: {init:[names]} or {init:null} (an init without a tool list), {raw:event}, or
      // {use?, result, useEvent?, resultEvent?} where the *Event objects add top-level event fields.
      for(const step of control.script){
        if(step.init!==undefined) init(step.init,step.version);
        else if(step.raw) process.stdout.write(JSON.stringify(step.raw)+'\n');
        else { if(step.use) send('assistant',[step.use],step.useEvent); send('user',[step.result],step.resultEvent); }
      }
      setTimeout(async()=>{
        send('assistant',[use(id)]);
        if(await hook('PreToolUse',{tool_use_id:id,tool_name:'Read',tool_input:{file_path:'fixture.txt'}})){
          log('protected-action');
          send('user',[result(id)]);
        }
      },500);
      return;
    }
    send('assistant',[use(id)]);
    if(control.mode==='unseen'){
      log('unseen-action');
      send('user',[result(id)]);
      setTimeout(async()=>{
        if(await hook('PreToolUse',{tool_use_id:'toolu_later',tool_name:'Read',tool_input:{file_path:'fixture.txt'}})) log('later-action');
      },1000);
    } else if(await hook('PreToolUse',{tool_use_id:id,tool_name:'Read',tool_input:{file_path:'fixture.txt'}})){
      log('protected-action');
      send('user',[result(id)]);
    }
  });
  setInterval(()=>{},1000);
}
start();
