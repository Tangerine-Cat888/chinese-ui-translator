import {test,expect,vi,beforeEach} from 'vitest';
vi.mock('obsidian',()=>({requestUrl:vi.fn()}));
import {requestUrl} from 'obsidian';
import {defaultProfile,serviceTransport,serviceUrl,listServiceModels} from '../src/services';
import {loadPreferences,profileFor} from '../src/preferences';
import {Engine} from '../src/core';
const keys=new Map<string,string>();
const keychain={getSecret:(id:string)=>keys.get(id)??null,setSecret:(id:string,value:string)=>{keys.set(id,value);}};
beforeEach(()=>{vi.mocked(requestUrl).mockReset();});
test.each([null, [], {translations:[null, {text:'ok'}]}, {translations:[{text:4},{text:'ok'}]}])('rejects malformed DeepL responses without leaking raw data: %j',async json=>{
 vi.mocked(requestUrl).mockResolvedValue({status:200,json} as any);
 await expect(serviceTransport('deepl',{...defaultProfile('deepl'),apiKey:'FAKE'})(request,new AbortController().signal)).rejects.toThrow('翻译服务');
});
test('invalid nested profile values cannot become credentials or endpoints',async()=>{
 const p=await loadPreferences({loadData:async()=>({schemaVersion:1,serviceId:[],profiles:{deepseek:{apiKey:{secret:'do-not-use'},baseUrl:9,model:null},openai:[]}}),saveData:vi.fn()},vi.fn());
 expect(profileFor(p)).toEqual(defaultProfile('deepseek'));expect(p.profiles.openai).toBeUndefined();
});
const request={messages:[{role:'user',content:JSON.stringify([{id:'0',text:'First label'},{id:'1',text:'Second label'}])}]};
test('plugin ID migration preserves profiles and writes once; clearing never reimports old data',async()=>{
 let data:any=null;
 const previous=vi.fn().mockResolvedValue({schemaVersion:1,serviceId:'custom',uiEnabled:false,profiles:{custom:{...defaultProfile('custom'),apiKey:'MIGRATION-FIXTURE',model:'saved-model'}}});
 const host={loadData:async()=>data,saveData:async(value:unknown)=>{data=structuredClone(value);}};
 const p=await loadPreferences(host,vi.fn(),previous,keychain);expect(p.uiEnabled).toBe(false);expect(profileFor(p).model).toBe('saved-model');expect(keychain.getSecret(data.profiles.custom.secretName)).toBe('MIGRATION-FIXTURE');expect(data.profiles.custom.apiKey).toBeUndefined();
 data.profiles.custom.apiKey='';expect(profileFor(await loadPreferences(host,vi.fn(),previous,keychain)).apiKey).toBe('');expect(previous).toHaveBeenCalledTimes(1);
});
test('malformed old ID configuration is preserved and never replaced with defaults',async()=>{
 const saveData=vi.fn();await expect(loadPreferences({loadData:async()=>null,saveData},vi.fn(),async()=>({schemaVersion:99}))).rejects.toThrow('格式不受支持');expect(saveData).not.toHaveBeenCalled();
});
test('migrate once to keychain references; clearing key never resurrects old encrypted settings',async()=>{
 let data:any=null;const legacy=vi.fn().mockResolvedValue({endpoint:'https://api.deepseek.com/chat/completions',apiKey:'FAKE-LEGACY-KEY',model:'old-model'});
 const host={loadData:async()=>data,saveData:async(value:unknown)=>{data=structuredClone(value);}};
 const prefs=await loadPreferences(host,legacy,undefined,keychain);expect(profileFor(prefs).apiKey).toBe('');expect(keychain.getSecret(data.profiles.deepseek.secretName)).toBe('FAKE-LEGACY-KEY');expect(data.profiles.deepseek.apiKey).toBeUndefined();
 data.profiles.deepseek.apiKey='';const cleared=await loadPreferences(host,legacy,undefined,keychain);expect(profileFor(cleared).apiKey).toBe('');expect(legacy).toHaveBeenCalledTimes(1);
});
test('provider profiles are isolated and full chat endpoint is normalized for model discovery',async()=>{
 const data={schemaVersion:1,serviceId:'custom',uiEnabled:true,profiles:{deepseek:{...defaultProfile('deepseek'),apiKey:'FIRST'},custom:{...defaultProfile('custom'),apiKey:'SECOND',baseUrl:'https://example.com/v1/chat/completions',model:'chosen'}}};
 const prefs=await loadPreferences({loadData:async()=>data,saveData:vi.fn()},vi.fn(),undefined,keychain);
 expect(keychain.getSecret(profileFor(prefs,'deepseek').secretName!)).toBe('FIRST');expect(keychain.getSecret(profileFor(prefs,'custom').secretName!)).toBe('SECOND');expect(serviceUrl('custom',profileFor(prefs),true)).toBe('https://example.com/v1/models');
});
test('DeepL batches plain text and preserves returned order without model or prompt fields',async()=>{
 vi.mocked(requestUrl).mockResolvedValue({status:200,json:{translations:[{text:'第一项'},{text:'第二项'}]}}as any);
 const transport=serviceTransport('deepl',{...defaultProfile('deepl'),apiKey:'FAKE'});
 const result:any=await transport(request,new AbortController().signal);expect(JSON.parse(result.choices[0].message.content)).toEqual({'0':'第一项','1':'第二项'});
 const args=vi.mocked(requestUrl).mock.calls[0][0]as any;expect(args.url).toBe('https://api-free.deepl.com/v2/translate');expect(JSON.parse(args.body)).toEqual({text:['First label','Second label'],source_lang:'EN',target_lang:'ZH-HANS'});
});
test('DeepLX uses its own protocol and optional bearer token; cancellation stops remaining items',async()=>{
 const controller=new AbortController();vi.mocked(requestUrl).mockImplementation((async()=>{controller.abort();return {status:200,json:{code:200,data:'译文'}};})as any);
 await expect(serviceTransport('deeplx',{...defaultProfile('deeplx'),apiKey:'TOKEN'})(request,controller.signal)).rejects.toThrow();
 expect(requestUrl).toHaveBeenCalledTimes(1);expect((vi.mocked(requestUrl).mock.calls[0][0]as any).headers.Authorization).toBe('Bearer TOKEN');
});
test('model listing deduplicates IDs and HTTP failures do not echo credentials',async()=>{
 vi.mocked(requestUrl).mockResolvedValueOnce({status:200,json:{data:[null,{}, {id:''},{id:'b'},{id:'a'},{id:'b'}]}}as any);
 expect(await listServiceModels('deepseek',{...defaultProfile('deepseek'),apiKey:'SECRET'},new AbortController().signal)).toEqual(['a','b']);
 vi.mocked(requestUrl).mockResolvedValueOnce({status:401,json:{error:{message:'SECRET'}}}as any);
 await expect(listServiceModels('deepseek',{...defaultProfile('deepseek'),apiKey:'SECRET'},new AbortController().signal)).rejects.toThrow('密钥无效');
});


test('a 50-second AI response survives both request and batch deadlines',async()=>{
 vi.useFakeTimers();
 const profile={...defaultProfile('custom'),baseUrl:'https://example.invalid',model:'test'};
 const engine=new Engine({endpoint:profile.baseUrl,model:profile.model,language:'简体中文',apiKey:'',online:true,glossary:{}},serviceTransport('custom',profile));
 try{
  vi.mocked(requestUrl).mockImplementation(()=>new Promise(resolve=>window.setTimeout(()=>resolve({
   status:200,json:{choices:[{message:{content:JSON.stringify({'0':'夹具标签'})}}]}
  } as Awaited<ReturnType<typeof requestUrl>>),50_000)) as ReturnType<typeof requestUrl>);
  const result=engine.translate({scope:'ui',text:'Fixture only label',context:'test'},new AbortController().signal);
  await vi.advanceTimersByTimeAsync(50_100);
  await expect(result).resolves.toBe('夹具标签');
  expect(requestUrl).toHaveBeenCalledTimes(1);
 }finally{engine.dispose();vi.useRealTimers();}
});

test('the 60-second AI timeout does not automatically resend or use a late result',async()=>{
 vi.useFakeTimers();
 const profile={...defaultProfile('custom'),baseUrl:'https://example.invalid',model:'test'};
 const engine=new Engine({endpoint:profile.baseUrl,model:profile.model,language:'简体中文',apiKey:'',online:true,glossary:{}},serviceTransport('custom',profile));
 const item={scope:'ui' as const,text:'Fixture only label',context:'test'};
 const reply=(value:string)=>({status:200,json:{choices:[{message:{content:JSON.stringify({'0':value})}}]}} as Awaited<ReturnType<typeof requestUrl>>);
 try{
  vi.mocked(requestUrl).mockImplementationOnce(()=>new Promise(resolve=>window.setTimeout(()=>resolve(reply('过期结果')),65_000)) as ReturnType<typeof requestUrl>).mockResolvedValueOnce(reply('新结果'));
  const failure=engine.translate(item,new AbortController().signal).catch((error:Error)=>error.message);
  await vi.advanceTimersByTimeAsync(66_000);
  expect(await failure).toContain('请求超时（60 秒）');
  expect(requestUrl).toHaveBeenCalledTimes(1);
  const retry=engine.translate(item,new AbortController().signal);
  await vi.advanceTimersByTimeAsync(100);
  await expect(retry).resolves.toBe('新结果');
  expect(requestUrl).toHaveBeenCalledTimes(2);
 }finally{engine.dispose();vi.useRealTimers();}
});
