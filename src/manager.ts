import {extractTheme,themeId,ThemeUi,styleSettingsId,type ThemeSource} from './theme-settings';
import {savePreferences,resolveProfile} from './secrets';
import {Plugin,PluginSettingTab,Setting,Notice,SecretComponent,requireApiVersion,Platform,FileSystemAdapter,normalizePath,type PluginManifest,type SettingDefinitionItem} from 'obsidian';
import {sha256Hex} from './hash';
import {Engine,type Config,type Transport} from './core';
import {SettingsStore,desktopTranslationFiles,mobileTranslationFiles,type TranslationFiles} from './storage';
import {Catalog} from './catalog';
import {extractLabels} from './scanner';
import {LocalUi,collectUiLabels} from './local-ui';
import {settingsLabels,settingsText,chatLabels,chatText} from './settings-adapters';
import {detectInterfaceLanguage,type LanguageResult} from './language';
import {defaultClock,type Clock} from './clock';
import {services,serviceTransport,engineConfig,listServiceModels,type ServiceId,type ServiceProfile} from './services';
import {defaults as preferenceDefaults,loadPreferences,profileFor,type Preferences} from './preferences';
import {viewOwner,type UiEntry} from './ui-context';
import {templateSource} from './numeric-template';
import {ProgressStore,type ProgressItem} from './translation-progress';
import {confirmLargeTranslation} from './translation-confirm';

interface Settings extends Config {uiEnabled:boolean;rememberApiKey:boolean;excludedPlugins:string}
const defaults:Settings={endpoint:'',model:'',apiKey:'',language:'简体中文',online:false,glossary:{},uiEnabled:true,rememberApiKey:false,excludedPlugins:''};
interface Internals {customCss?:{theme?:string};setting?:{activeTab?:{id:string;containerEl:HTMLElement};modalEl?:HTMLElement;open?:()=>void;close?:()=>void;openTabById?:(id:string)=>void};plugins:{manifests:Record<string,PluginManifest & {dir?:string}>;enabledPlugins?:Set<string>;plugins?:Record<string,unknown>};}
export default class TranslationManager extends Plugin {
 settings:Settings={...defaults};catalog!:Catalog;
 private files!:TranslationFiles;
 preferences:Preferences=preferenceDefaults();serviceBusy=false;private preferencesReady=false;
 busyId='';progress='';private job?:AbortController;private closed=false;private stopped=false;
 private serviceJobs=new Set<AbortController>();
 private docs=new Map<Document,MutationObserver>();private sessions=new Map<HTMLElement,{id:string;session:LocalUi}>();private hooks:(()=>void)[]=[];private timer?:()=>void;
 private clock:Clock=defaultClock;
 private status?:HTMLElement;private tab!:ManagerSettings;private catalogReady=false;
 private themeUi!:ThemeUi;private theme?:ThemeSource;private themeRevision=0;private themeLoading='';
 currentThemeName(){return this.host.customCss?.theme||'';}
 async readTheme():Promise<ThemeSource>{
  const name=this.currentThemeName();if(!name)throw new Error('当前使用默认主题，没有主题配置可汉化');
  if(name==='.'||name==='..'||/[\\/:]/.test(name))throw new Error('主题目录名称无效');
  const path=`${this.app.vault.configDir}/themes/${name}/theme.css`;
  const source=await this.app.vault.adapter.read(path);
  if(name!==this.currentThemeName())throw new Error('当前主题已切换，请重试');
  return extractTheme(source,name,path);
 }
 private async loadTheme(){
  const revision=++this.themeRevision;this.themeUi.stop();this.theme=undefined;this.themeLoading=this.currentThemeName();
  try{const theme=await this.readTheme();if(!this.stopped&&revision===this.themeRevision)this.theme=theme;}catch{/* No supported theme: keep its original UI. The explicit action reports errors. */}
  if(!this.stopped&&revision===this.themeRevision)this.refresh();
 }
 private languages=new Map<string,Promise<LanguageResult>>();
 private observedLabels=new Map<string,Set<string>>();
 private observedContexts=new Map<string,Map<string,UiEntry>>();
 private rememberSettings(){
  const tab=this.host.setting?.activeTab;if(this.closed||!tab?.containerEl?.isConnected||(tab.id===this.manifest.id||tab.id===styleSettingsId))return;
  const manifest=this.host.plugins.manifests[tab.id];if(!manifest)return;
  const key=tab.id+'@'+manifest.version;const saved=this.observedLabels.get(key)||new Set<string>();
  const session=this.sessions.get(tab.containerEl)?.session;
  const entries=this.observedContexts.get(key)||new Map<string,UiEntry>();
  const remember=(entry:UiEntry)=>{if(entries.size<3000)entries.set(JSON.stringify([entry.text,entry.role]),entry);};
  for(const label of session?session.collect(this.names(),remember):collectUiLabels(tab.containerEl,this.names(),undefined,undefined,remember,settingsLabels(tab.id))){if(saved.size>=3000)break;saved.add(label);}
  this.observedContexts.set(key,entries);
  this.observedLabels.set(key,saved);
 }
 private get host(){return this.app as unknown as Internals;}
 manifests(){return Object.values(this.host.plugins.manifests).filter(m=>m.id!==this.manifest.id&&m.id!=='bilingual-assistant').sort((a,b)=>a.name.localeCompare(b.name));}
 names(){return new Set(this.manifests().flatMap(m=>[m.name,m.id]));}
 async englishPlugins(){
  const manifests=this.manifests(),names=this.names();const visible:typeof manifests=[];let chinese=0,unknown=0;
  for(const manifest of manifests){
   if(this.stopped)break;
   if(this.catalog.get(manifest.id,this.settings.language)){visible.push(manifest);continue;}
   const key=manifest.id+'@'+manifest.version;
   let job=this.languages.get(key);if(!job){job=(async()=>{try{const source=await this.app.vault.adapter.read(`${manifest.dir||`${this.app.vault.configDir}/plugins/${manifest.id}`}/main.js`);return await detectInterfaceLanguage(source,names);}catch{return {kind:'unknown',english:0,chinese:0};}})();this.languages.set(key,job);}
   const result=await job;if(result.kind==='english'||(result.kind==='unknown'&&this.observedLabels.get(key)?.size))visible.push(manifest);else if(result.kind==='chinese')chinese++;else unknown++;
  }
  return {visible,chinese,unknown};
 }
 async onload(){
  if(this.manifest.id==='chinese-ui-translator'&&this.host.plugins.enabledPlugins?.has('bilingual-assistant')){
   new Notice('请先停用旧版 bilingual-assistant，再启用 Chinese UI Translator；旧配置和词典会自动迁移。');
   throw new Error('旧版汉化插件仍启用，已停止加载以避免重复修改界面');
  }
  const {adapter,configDir}=this.app.vault;
  const desktop=Platform.isDesktopApp&&!Platform.isMobile;
  const legacy=desktop&&adapter instanceof FileSystemAdapter?new SettingsStore(adapter.getBasePath()):undefined;
  this.files=legacy?desktopTranslationFiles(legacy.directory):mobileTranslationFiles(adapter,normalizePath(this.manifest.dir||`${configDir}/plugins/${this.manifest.id}`));
  this.catalog=new Catalog(this.files);this.themeUi=new ThemeUi(this.catalog,this.clock);
  try{this.preferences=await loadPreferences(this,async()=>legacy?legacy.load():{},async()=>{
   if(this.manifest.id!=='chinese-ui-translator')return null;
   const oldPath=`${this.app.vault.configDir}/plugins/bilingual-assistant/data.json`;
   return await this.app.vault.adapter.exists(oldPath)?JSON.parse(await this.app.vault.adapter.read(oldPath)) as unknown:null;
  },this.app.secretStorage);this.preferencesReady=true;this.syncSettings();}catch(e){new Notice((e as Error).message);}
  try{await this.catalog.load();this.catalogReady=true;}catch{new Notice('汉化词典读取失败，已保留文件，暂停词典写入');}
  // Migration deliberately disables the old automatic-network mode.
  this.settings.online=false;
  this.tab=new ManagerSettings(this);this.addSettingTab(this.tab);
  const openSettings=()=>{this.host.setting?.open?.();this.host.setting?.openTabById?.(this.manifest.id);};
  if(desktop){this.status=this.addStatusBarItem();this.updateStatus();this.status.onclick=openSettings;}
  this.addCommand({id:'manage-translations',name:'管理插件汉化',callback:openSettings});
  this.addCommand({id:'toggle-ui',name:'暂停／恢复已保存汉化',callback:()=>{void this.applySettings({...this.settings,uiEnabled:!this.settings.uiEnabled}).catch((e:unknown)=>new Notice(e instanceof Error?e.message:String(e)));}});
  this.watchLifecycle();
  void this.loadTheme();
  this.registerEvent(this.app.workspace.on('css-change',()=>{void this.loadTheme();}));
  this.registerEvent(this.app.workspace.on('layout-change',()=>this.schedule()));
  if(desktop){
   this.registerEvent(this.app.workspace.on('window-open',(_leaf,win)=>{this.watch(win.document);this.schedule();}));
   this.registerEvent(this.app.workspace.on('window-close',(_leaf,win)=>this.release(win.document)));
  }
  // The main document anchors lifecycle tracking; every popout is registered separately.
  this.app.workspace.onLayoutReady(()=>{if(!this.stopped){this.watch(this.app.workspace.containerEl.ownerDocument);this.refresh();}});
 }
 private watchLifecycle(){
  const setting=this.host.setting;if(!setting)return;
  // Wrapper must preserve the host method's dynamic this while retaining its plugin owner.
  // eslint-disable-next-line @typescript-eslint/no-this-alias -- Preserve the host method dynamic receiver and plugin owner separately.
  const owner=this;
  for(const name of ['open','close','openTabById'] as const){const original=setting[name];if(typeof original!=='function')continue;
   const wrapped=function(this:unknown,...args:unknown[]){
    owner.rememberSettings();
    // Compare against the main document, never the active popout being closed.
      if(name==='close'){owner.closed=true;const doc=setting.activeTab?.containerEl?.ownerDocument||setting.modalEl?.ownerDocument;if(doc&&doc!==owner.app.workspace.containerEl.ownerDocument)owner.release(doc);else owner.stopSessions();}
    const result:unknown=Reflect.apply(original,this,args);if(name==='open')owner.closed=false;owner.schedule();return result;
   };
   (setting as Record<string,unknown>)[name]=wrapped;this.hooks.push(()=>{if(setting[name]===wrapped)(setting as Record<string,unknown>)[name]=original;});
  }
 }
 private watch(doc:Document){if(this.docs.has(doc)||!doc.defaultView)return;const observer=new doc.defaultView.MutationObserver(records=>{if(records.some(r=>[...r.addedNodes,...r.removedNodes].some(n=>n.nodeType===1)))this.schedule();});observer.observe(doc.body,{childList:true,subtree:true});this.docs.set(doc,observer);}
 private release(doc:Document){this.themeUi?.release(doc);for(const [root,record] of this.sessions)if(root.ownerDocument===doc){record.session.stop();this.sessions.delete(root);}this.docs.get(doc)?.disconnect();this.docs.delete(doc);}
 private schedule(){if(this.stopped||this.timer)return;this.timer=this.clock.set(()=>{this.timer=undefined;this.refresh();},100);}
 private stopSessions(){this.themeUi?.stop();this.sessions.forEach(r=>r.session.stop());this.sessions.clear();}
 refresh(){
  if(this.stopped)return;
  if(this.themeLoading!==this.currentThemeName())void this.loadTheme();
  this.rememberSettings();
  const roots=new Map<HTMLElement,string>();const tab=this.host.setting?.activeTab;
  if(!this.closed&&tab?.containerEl?.isConnected){this.watch(tab.containerEl.ownerDocument);if(tab.id!==this.manifest.id&&this.host.plugins.manifests[tab.id])roots.set(tab.containerEl,tab.id);}
  const owners=new Map<HTMLElement,string>();
  const installed=new Set(this.manifests().map(m=>m.id));
  this.app.workspace.iterateAllLeaves(leaf=>{
   this.watch(leaf.view.containerEl.ownerDocument);
   const id=viewOwner(leaf.view,this.host.plugins.plugins||{},installed);
   const root=leaf.view.containerEl.closest<HTMLElement>('.workspace-leaf-content[data-type]')||leaf.view.containerEl.querySelector<HTMLElement>('.workspace-leaf-content[data-type]');
   if(id&&root)owners.set(root,id);
  });
  for(const doc of this.docs.keys()){
   doc.querySelectorAll<HTMLElement>('.menu:not(.suggestion-container)').forEach(root=>roots.set(root,''));
   // Dialog ownership is unknown: use only unambiguous saved labels, as for menus.
   doc.querySelectorAll<HTMLElement>('.modal:not(.mod-settings),[role="dialog"]').forEach(root=>{
    if(root.querySelector('.vertical-tab-content-container')||[...roots.keys()].some(existing=>root.contains(existing)||existing.contains(root)))return;
    roots.set(root,'');
   });
   // Only explicit controls in custom plugin views; never Markdown or file titles.
   const builtin=new Set(['markdown','file-explorer','search','backlink','outgoing-link','tag','outline','canvas','graph','localgraph','bookmarks','empty','pdf','image','audio','video']);
   doc.querySelectorAll<HTMLElement>('.workspace-leaf-content[data-type]').forEach(root=>{if(!builtin.has(root.dataset.type||''))roots.set(root,owners.get(root)||'');});
  }
  if(!this.settings.uiEnabled)roots.clear();
  for(const [root,id] of roots)if(!id&&[...roots].some(([parent,owner])=>owner&&parent!==root&&parent.contains(root)))roots.delete(root);
  const names=this.names();
  for(const [root,record] of this.sessions)if(!root.isConnected||!roots.has(root)||roots.get(root)!==record.id){record.session.stop();this.sessions.delete(root);}
  for(const [root,id] of roots)if(!this.sessions.has(root))this.sessions.set(root,{id,session:new LocalUi(root,(text,role)=>this.catalog.lookup(text,this.settings.language,id||undefined,names,installed,role),this.clock,root===tab?.containerEl?settingsLabels(id):chatLabels(id,root.dataset.type||''),root===tab?.containerEl?(text,el)=>this.catalog.get(id,this.settings.language)?.enabled?settingsText(id,text,el):undefined:text=>this.catalog.get(id,this.settings.language)?.enabled?chatText(id,root.dataset.type||'',text):undefined,id===styleSettingsId?el=>!el.closest('.style-settings-container,.style-settings-heading'):undefined)});
  this.themeUi.refresh([...roots].filter(([,id])=>id===styleSettingsId).map(([root])=>root),this.theme?.name===this.currentThemeName()?this.theme:undefined,this.settings.language);
  this.updateStatus();
 }
 private updateStatus(){if(this.status)this.status.textContent=this.busyId?'插件汉化：处理中':this.settings.uiEnabled?'插件汉化：已开启':'插件汉化：已暂停';}
 private syncSettings(){const p=profileFor(this.preferences);let endpoint='';try{endpoint=engineConfig(this.preferences.serviceId,p).endpoint;}catch{/* An incomplete draft has no usable endpoint yet. */}this.settings={...this.settings,uiEnabled:this.preferences.uiEnabled,apiKey:p.apiKey,endpoint,model:services[this.preferences.serviceId].kind==='ai'?p.model:this.preferences.serviceId,language:'简体中文',online:false};}
 private async persist(preferences:Preferences){if(!this.preferencesReady)throw new Error('配置未成功读取，暂不覆盖原文件');this.preferences=await savePreferences(this,preferences,this.app.secretStorage);this.syncSettings();}
 async applySettings(settings:Settings){if(this.busyId||this.serviceBusy)throw new Error('请先等待当前任务完成');await this.persist({...this.preferences,uiEnabled:settings.uiEnabled});this.stopSessions();this.refresh();}
 async saveService(id:ServiceId,profile:ServiceProfile){if(this.busyId)throw new Error('请先等待汉化完成');await this.persist({...this.preferences,serviceId:id,profiles:{...this.preferences.profiles,[id]:{...profile}}});}
 async setEnabled(id:string,enabled:boolean){if(!this.catalogReady)throw new Error('词典尚未正常加载');if(this.busyId)throw new Error('请先等待当前汉化完成');const pack=this.catalog.get(id,this.settings.language);if(!pack)return;await this.catalog.save({...pack,enabled});this.stopSessions();this.refresh();}
 cancel(){this.job?.abort();}
 private transport():Transport{return serviceTransport(this.preferences.serviceId,resolveProfile(profileFor(this.preferences),this.app.secretStorage));}
 async fetchModels(id:ServiceId,profile:ServiceProfile){if(this.stopped)throw new Error('插件已卸载');profile=resolveProfile(profile,this.app.secretStorage);const controller=new AbortController();this.serviceJobs.add(controller);try{return await listServiceModels(id,profile,controller.signal);}finally{this.serviceJobs.delete(controller);}}
 async testService(id:ServiceId,profile:ServiceProfile){if(this.stopped)throw new Error('插件已卸载');profile=resolveProfile(profile,this.app.secretStorage);const config=engineConfig(id,profile);const engine=new Engine(config,serviceTransport(id,profile),this.clock);const controller=new AbortController();this.serviceJobs.add(controller);try{return await engine.translate({scope:'ui',text:'The connection works.',context:'Connection test'},controller.signal);}finally{engine.dispose();this.serviceJobs.delete(controller);}}
 async translateTheme(onProgress:(s:string)=>void=()=>{}){
  if(this.busyId||this.serviceBusy)throw new Error('已有任务正在进行');
  if(!this.catalogReady||!this.preferencesReady)throw new Error('请先检查配置和词典文件');
  if(!this.host.plugins.plugins?.[styleSettingsId])throw new Error('请先安装并启用 Style Settings');
  const name=this.currentThemeName();if(!name)throw new Error('当前使用默认主题，没有主题配置可汉化');
  const id=themeId(name),abort=new AbortController();this.job=abort;this.busyId=id;this.updateStatus();
  const report=(s:string)=>{this.progress=s;onProgress(s);};let engine:Engine|undefined;
  try{
   report('正在读取当前主题配置…');const theme=await this.readTheme();
   if(!theme.entries.length)throw new Error('当前主题没有可汉化的英文 Style Settings 配置项');
   const config={...this.settings,...engineConfig(this.preferences.serviceId,resolveProfile(profileFor(this.preferences),this.app.secretStorage)),online:true};
   const previous=this.catalog.get(id,config.language);const store=new ProgressStore(this.files,id,config.language);
   const configHash=sha256Hex(JSON.stringify([this.preferences.serviceId,config.endpoint,config.model,config.language,config.glossary]));
   const loaded=await store.load();const checkpoint=loaded?.configHash===configHash?loaded:undefined;
   const strings:Record<string,string>={};
   const items:ProgressItem[]=theme.entries.map(entry=>{
    const saved=previous?.strings[entry.key];const resumed=checkpoint?.items.find(item=>item.key===entry.key&&item.text===entry.text);
    const value=saved??resumed?.value;if(value!==undefined)strings[entry.key]=value;
    return {text:entry.text,role:entry.role,key:entry.key,...(value===undefined?{}:{value})};
   });
   const missing=items.filter(item=>item.value===undefined);
   if(!await confirmLargeTranslation(this.app,missing.length,abort.signal))throw new Error('已取消翻译，已保存进度可在下次继续');
   const check=()=>{if(abort.signal.aborted||this.stopped)throw new Error('已取消翻译，已保存进度可在下次继续');if(name!==this.currentThemeName())throw new Error('当前主题已切换，请返回后继续汉化');};check();
   const progress={sourceHash:theme.hash,configHash,items};if(missing.length)await store.save(progress);
   engine=new Engine(config,this.transport(),this.clock);
   const byKey=new Map(theme.entries.map(entry=>[entry.key,entry]));
   for(let i=0;i<missing.length;i+=12){
    check();const batch=missing.slice(i,i+12);
    report(`正在汉化主题：已完成 ${i}/${missing.length} 条`);check();
    const results=await Promise.allSettled(batch.map(item=>engine!.translate({scope:'ui',text:item.text,context:`Theme Style Settings; UI role: ${item.role}; ${byKey.get(item.key!)!.context}; preserve identifiers and product names`},abort.signal)));
    batch.forEach((item,j)=>{const result=results[j];if(result.status==='fulfilled'){item.value=result.value;strings[item.key!]=result.value;}});
    await store.save(progress);const failure=results.find(result=>result.status==='rejected');if(failure?.status==='rejected')throw failure.reason;
   }
   check();const current=await this.readTheme();if(current.hash!==theme.hash)throw new Error('主题配置在汉化期间发生变化，请重新汉化');check();
   await this.catalog.save({pluginId:id,version:theme.hash,sourceHash:theme.hash,language:config.language,enabled:true,updatedAt:new Date().toISOString(),strings});
   this.themeRevision++;this.theme=theme;this.themeLoading=name;this.stopSessions();this.refresh();
   report(`已保存 ${items.length} 条；新增翻译 ${missing.length} 条`);return {total:items.length,translated:missing.length};
  }finally{engine?.dispose();this.busyId='';this.job=undefined;this.updateStatus();if(!this.stopped&&this.host.setting?.activeTab?.id===this.manifest.id&&this.tab.containerEl?.isConnected)this.tab.refreshSettings();}
 }
 async translatePlugin(id:string,onProgress:(s:string)=>void=()=>{}){
  if(this.busyId||this.serviceBusy)throw new Error('已有任务正在进行');if(!this.catalogReady)throw new Error('词典尚未正常加载');if(!this.preferencesReady)throw new Error('请先检查配置文件');
  const manifest=this.host.plugins.manifests[id];if(!manifest||id===this.manifest.id)throw new Error('未找到目标插件');
  if(!this.settings.endpoint||!this.settings.model)throw new Error('请先保存翻译服务地址和模型');
  const config={...this.settings,...engineConfig(this.preferences.serviceId,resolveProfile(profileFor(this.preferences),this.app.secretStorage)),online:true,glossary:{...this.settings.glossary}};const language=config.language;const abort=new AbortController();this.job=abort;this.busyId=id;this.updateStatus();
  const report=(s:string)=>{this.progress=s;onProgress(s);};let engine:Engine|undefined;
  try{
   report('正在扫描插件界面词条…');
   const path=`${manifest.dir||`${this.app.vault.configDir}/plugins/${id}`}/main.js`;
   const source=await this.app.vault.adapter.read(path);const hash=sha256Hex(source);
   this.rememberSettings();
   const extracted=await extractLabels(source,this.names(),abort.signal);const templates=extracted.filter(text=>text.includes('⟦BA0⟧'));
   const normalize=(text:string)=>templateSource(text,templates);
   const labels=[...new Set([...extracted,...[...(this.observedLabels.get(id+'@'+manifest.version)||[])].map(normalize)])];const previous=this.catalog.get(id,language);
   const progressStore=new ProgressStore(this.files,id,language);
   const configHash=sha256Hex(JSON.stringify([this.preferences.serviceId,config.endpoint,config.model,language,config.glossary]));
   const loaded=await progressStore.load();
   const checkpoint=loaded?.configHash===configHash?loaded:undefined;
   if(checkpoint?.sourceHash===hash)for(const item of checkpoint.items)if(!labels.includes(item.text))labels.push(item.text);
   const strings={...previous?.strings};
   const contexts=Object.fromEntries(Object.entries(previous?.contexts||{}).map(([role,entries])=>[role,{...entries}]));
   const roles=new Map<string,Set<string>>();
   for(const entry of this.observedContexts.get(id+'@'+manifest.version)?.values()||[]){const text=normalize(entry.text),set=roles.get(text)||new Set<string>();set.add(entry.role);roles.set(text,set);}
   const candidates=new Set(labels);
   const resumed=(checkpoint?.items||[]).filter(item=>candidates.has(item.text));
   let recovered=0;
   for(const item of resumed){
    if(item.role){const set=roles.get(item.text)||new Set<string>();set.add(item.role);roles.set(item.text,set);}
    if(item.value===undefined)continue;
    if(item.role){
     contexts[item.role]||={};
     if(!Object.hasOwn(contexts[item.role],item.text)){contexts[item.role][item.text]=item.value;recovered++;}
    }else if(!Object.hasOwn(strings,item.text)){recovered++;}
    if(!Object.hasOwn(strings,item.text))strings[item.text]=item.value;
   }
   const missing:ProgressItem[]=labels.flatMap(text=>{
    const observed=roles.get(text);
    return observed?.size?[...observed].filter(role=>!Object.hasOwn(contexts[role]||{},text)).map(role=>({text,role})):Object.hasOwn(strings,text)?[]:[{text,role:''}];
   });
   if(!labels.length)throw new Error('没有识别到可翻译的英文词条；请先打开目标插件设置页，再返回补翻');
   if(!await confirmLargeTranslation(this.app,missing.length,abort.signal))throw new Error('已取消翻译，已保存进度可在下次继续');
   if(abort.signal.aborted||this.stopped)throw new Error('已取消翻译，已保存进度可在下次继续');
   const progress={sourceHash:hash,configHash,items:[...resumed.filter(item=>item.value!==undefined),...missing]};
   if(missing.length)await progressStore.save(progress);
   engine=new Engine(config,this.transport(),this.clock);
   const progressText=(completed:number)=>`正在汉化：已恢复 ${recovered} 条，本轮已完成 ${completed}/${missing.length} 条`;
   report(progressText(0));
   for(let i=0;i<missing.length;i+=12){
    if(abort.signal.aborted)throw new Error('已取消翻译，已保存进度可在下次继续');
    const batch=missing.slice(i,i+12);const values=await Promise.allSettled(batch.map(({text,role})=>engine!.translate({scope:'ui',text,context:`Plugin interface: ${id}; UI role: ${role||'unspecified'}; keep product names unchanged; preserve numeric placeholder tokens exactly`},abort.signal)));
    batch.forEach((item,j)=>{const result=values[j];if(result.status==='fulfilled'){item.value=result.value;const {text,role}=item;if(role){contexts[role]||={};contexts[role][text]=result.value;}if(!Object.hasOwn(strings,text))strings[text]=result.value;}});
    await progressStore.save(progress);
    const completed=missing.filter(item=>item.value!==undefined).length;
    report(progressText(completed));
    const failure=values.find(result=>result.status==='rejected');
    if(failure?.status==='rejected'){
     if(abort.signal.aborted)throw new Error('已取消翻译，已保存进度可在下次继续');
     if(!recovered&&!completed)throw failure.reason;
     const reason=failure.reason instanceof Error?failure.reason.message:String(failure.reason);
     throw new Error(`${reason}。已暂存 ${recovered+completed} 条供下次续译，当前词典未更新`,{cause:failure.reason});
    }
   }
   if(abort.signal.aborted||this.stopped)throw new Error('已取消翻译，已保存进度可在下次继续');
   const currentSource=await this.app.vault.adapter.read(path);if(sha256Hex(currentSource)!==hash)throw new Error('插件代码在汉化期间发生变化，请重新汉化');
   if(abort.signal.aborted||this.stopped)throw new Error('已取消翻译，已保存进度可在下次继续');
   await this.catalog.save({pluginId:id,version:manifest.version,sourceHash:hash,language,enabled:true,updatedAt:new Date().toISOString(),strings,contexts});
   this.stopSessions();this.refresh();const total=Object.keys(strings).length;report(`已保存 ${total} 条；新增翻译 ${missing.length} 条`);return {total,translated:missing.length};
  }finally{engine?.dispose();this.busyId='';this.job=undefined;this.updateStatus();if(!this.stopped&&this.host.setting?.activeTab?.id===this.manifest.id&&this.tab.containerEl?.isConnected)this.tab.refreshSettings();}
 }
 onunload(){this.stopped=true;this.job?.abort();this.serviceJobs.forEach(c=>c.abort());this.serviceJobs.clear();this.timer?.();this.docs.forEach(o=>o.disconnect());this.docs.clear();this.stopSessions();this.hooks.forEach(f=>f());}
}

class ManagerSettings extends PluginSettingTab {
 private opened=new Map<string,boolean>();
 private query='';
 private selected?:ServiceId;
 private drafts=new Map<ServiceId,ServiceProfile>();
 private models=new Map<ServiceId,string[]>();
 private manual=new Set<ServiceId>();
 constructor(private manager:TranslationManager){super(manager.app,manager);}
 private section(el:HTMLElement,id:string,title:string,description:string,initial=false){
  const details=el.createEl('details',{cls:'ba-settings-section'});details.open=this.opened.get(id)??initial;
  const summary=details.createEl('summary');const label=summary.createSpan({cls:'ba-section-label'});
  label.createSpan({cls:'ba-section-title',text:title});
  const caption=label.createSpan({cls:'ba-section-description',text:description});
  details.addEventListener('toggle',()=>{this.opened.set(id,details.open);});
  summary.addEventListener('keydown',event=>{if(event.key==='ArrowRight'||event.key==='ArrowLeft'){event.preventDefault();details.open=event.key==='ArrowRight';this.opened.set(id,details.open);}});
  return {details,caption,body:details.createDiv({cls:'ba-section-body'})};
 }
 getSettingDefinitions():SettingDefinitionItem[]{
  return [{name:'插件汉化管理',aliases:['翻译服务','API Key','模型','DeepSeek','OpenAI','DeepL','词典'],render:setting=>{setting.settingEl.empty();setting.settingEl.addClass('ba-custom-settings');setting.settingEl.parentElement?.classList.add('ba-settings-container');this.renderSettings(setting.settingEl);}}];
 }
 display(){
  this.renderSettings(this.containerEl);
 }
 refreshSettings(){
  if(requireApiVersion('1.13.0'))this.update();
  else this.display();
 }
 private themeSettings(el:HTMLElement){
  const p=this.manager;const section=this.section(el,'theme','当前主题汉化','汉化当前主题在 Style Settings 中的标题、说明和选项。',true);
  const render=()=>{
   section.body.empty();const name=p.currentThemeName();
   if(!name){section.body.createEl('p',{text:'当前使用默认主题，没有主题配置可汉化。'});return;}
   const id=themeId(name),pack=p.catalog.get(id,p.settings.language);
   const row=new Setting(section.body).setName(name).setDesc(p.busyId===id?p.progress:pack?`${pack.enabled?'中文已启用':'已恢复英文'} · 已保存 ${Object.keys(pack.strings).length} 条`:'未汉化 · 需要启用 Style Settings');
   row.addButton(b=>b.setButtonText(pack?'补翻新增':'汉化').setDisabled(!!p.busyId||p.serviceBusy).onClick(async()=>{
    try{const result=p.translateTheme(()=>render());render();const r=await result;new Notice(`${name}：已保存 ${r.total} 条，新增翻译 ${r.translated} 条`);}catch(e){new Notice((e as Error).message);}finally{render();}
   }));
   if(pack)row.addButton(b=>b.setButtonText(pack.enabled?'恢复英文':'启用中文').setDisabled(!!p.busyId).onClick(async()=>{try{await p.setEnabled(id,!pack.enabled);render();}catch(e){new Notice((e as Error).message);}}));
   if(p.busyId===id)new Setting(section.body).setName('主题汉化进行中').setDesc(p.progress).addButton(b=>b.setButtonText('取消').onClick(()=>p.cancel()));
   section.body.createEl('p',{text:'主题更新后可补翻新增。仅翻译配置文字，不修改主题文件或选项值；浏览设置不会联网。'});
  };render();
 }
 private renderSettings(el:HTMLElement){
  const p=this.manager;el.empty();el.dataset.baIgnore='';el.addClass('ba-settings');
  const intro=el.createDiv({cls:'ba-settings-intro'});new Setting(intro).setName('插件汉化管理').setHeading();intro.createEl('p',{text:'配置翻译服务，按需汉化插件界面。'});
  const status=el.createDiv({cls:'ba-settings-status'});
  new Setting(status).setName('显示已保存的中文').setDesc('随时切换中英文，已保存的词典会保留。').addToggle(t=>t.setValue(p.settings.uiEnabled).onChange(async value=>{try{await p.applySettings({...p.settings,uiEnabled:value});}catch(e){new Notice((e as Error).message);this.refreshSettings();}}));
  new Setting(el).setName('翻译配置').setHeading();this.serviceSettings(el);
  this.themeSettings(el);
  new Setting(el).setName('插件与词典').setHeading();
  const plugins=this.section(el,'plugins','插件汉化','查找英文插件，生成或管理已保存的中文词典。',true);
  const search=new Setting(plugins.body).setName('查找插件');const summary=plugins.body.createEl('p',{cls:'ba-list-summary',text:'正在本地识别插件界面语言…'});summary.setAttribute('aria-live','polite');const list=plugins.body.createDiv({cls:'ba-plugin-list'});
  let candidates=p.manifests().filter(m=>p.catalog.get(m.id,p.settings.language));let ready=false;
  const render=()=>{
   list.empty();const matching=candidates.filter(m=>(m.name+' '+m.id).toLowerCase().includes(this.query.toLowerCase()));
   if(ready&&!matching.length)list.createEl('p',{cls:'ba-empty',text:this.query?'没有匹配的插件，试试其他名称。':'没有检测到需要汉化的英文插件。'});
   for(const manifest of matching){
    const pack=p.catalog.get(manifest.id,p.settings.language);const count=pack?Object.keys(pack.strings).length:0;
    const desc=p.busyId===manifest.id?p.progress:!pack?'未汉化':`${pack.enabled?'中文已启用':'已恢复英文'} · 已保存 ${count} 条${pack.version!==manifest.version?' · 插件版本变化，可补翻':''}`;
    const row=new Setting(list).setName(manifest.name).setDesc(desc);
    row.addButton(b=>b.setButtonText(pack?'补翻新增':'汉化').setDisabled(!!p.busyId).onClick(async()=>{
     const result=p.translatePlugin(manifest.id,()=>render());render();
     try{const r=await result;new Notice(`${manifest.name}：已保存 ${r.total} 条，新增翻译 ${r.translated} 条`);}catch(e){new Notice((e as Error).message);}finally{render();}
    }));
    if(pack)row.addButton(b=>b.setButtonText(pack.enabled?'恢复英文':'启用中文').setDisabled(!!p.busyId).onClick(async()=>{try{await p.setEnabled(manifest.id,!pack.enabled);render();}catch(e){new Notice((e as Error).message);}}));
   }
   if(p.busyId)new Setting(list).setName('汉化进行中').setDesc(p.progress).addButton(b=>b.setButtonText('取消').onClick(()=>p.cancel()));
  };
  search.addText(t=>t.setPlaceholder('插件名称或 ID').setValue(this.query).onChange(v=>{this.query=v;render();}));render();
  void p.englishPlugins().then(result=>{if(!summary.isConnected)return;candidates=result.visible;ready=true;summary.textContent=`显示 ${candidates.length} 个英文或已汉化插件；已隐藏 ${result.chinese} 个中文或内置中文支持的插件${result.unknown?`，${result.unknown} 个未能确定语言`:''}。识别只在本地进行。`;render();});
  const help=this.section(el,'help','使用说明','了解汉化范围、词典保存与原文保护。');
  help.body.createEl('p',{text:'点击“汉化”后才会请求翻译服务。译文保存在本机，之后打开界面直接应用。插件名字、笔记和插件文件保持原样。'});
  help.body.createEl('p',{text:'可识别的静态英文词条会保存为词典；运行时拼接文本、图片内文字可能无法覆盖。菜单按已保存原文精确匹配，存在歧义时保留英文。'});
 }
 private serviceSettings(el:HTMLElement){
  const p=this.manager;let selected=this.selected??p.preferences.serviceId;
  const {drafts,models,manual}=this;
  const {caption:summary,body}=this.section(el,'service','翻译服务',`当前服务：${services[p.preferences.serviceId].name}`,!profileFor(p.preferences).secretName);
  const form=body.createDiv();const feedback=body.createEl('p',{cls:'ba-service-feedback'});feedback.setAttribute('aria-live','polite');
  const guide=body.createEl('aside',{cls:'ba-keychain-guide',attr:{'aria-label':'首次配置密钥'}});
  guide.createDiv({cls:'ba-keychain-guide-title',text:'首次配置密钥'});
  const steps=guide.createEl('ol');
  for(const [title,description] of [
   ['添加密钥','点击 API Key 旁的“链接…”（已关联时为“更改”），再选“添加密钥…”。'],
   ['填写并选择','ID 是密钥名称，例如 deepseek；密钥值粘贴服务商提供的 API Key。保存后选中它，再保存。'],
   ['验证连接','回到这里，点击“保存并测试”，看到“测试成功”即可开始汉化。']
  ]){const item=steps.createEl('li');item.createEl('strong',{text:title});item.createSpan({text:description});}
  guide.createEl('p',{cls:'ba-keychain-guide-footnote',text:'已有密钥？直接从钥匙串中选择即可。解除关联不会删除共享密钥，可在 Obsidian「设置 → 钥匙串」中管理。'});
  const render=()=>{
   form.empty();const id=selected;let draft=drafts.get(id);if(!draft){draft=profileFor(p.preferences,id);drafts.set(id,draft);}const profile=draft;
   new Setting(form).setName('翻译服务').addDropdown(d=>{d.addOptions(Object.fromEntries(Object.entries(services).map(([key,s])=>[key,s.name]))).setValue(id).setDisabled(p.serviceBusy).onChange(value=>{selected=value as ServiceId;this.selected=selected;feedback.textContent='';render();});});
   new Setting(form).setName(id==='deeplx'?'访问密钥（可选）':'API Key').addComponent(el=>new SecretComponent(p.app,el).setValue(profile.secretName||'').onChange(value=>{if(!p.serviceBusy){profile.secretName=value||'';profile.apiKey='';}}));
   if(id==='deepl')new Setting(form).setName('账户类型').addDropdown(d=>d.addOptions({free:'DeepL API Free',pro:'DeepL API Pro'}).setValue(profile.plan).setDisabled(p.serviceBusy).onChange(v=>profile.plan=v as 'free'|'pro'));
   if(id==='custom'||id==='deeplx')new Setting(form).setName('服务地址').setDesc(id==='deeplx'?'你的 DeepLX 实例地址':'兼容 OpenAI 的服务地址，可填写完整接口地址').addText(t=>t.setValue(profile.baseUrl).setDisabled(p.serviceBusy).onChange(v=>profile.baseUrl=v.trim()));
   if(services[id].kind==='ai'){
    const choices=models.get(id)||[];const row=new Setting(form).setName('模型');
    if(choices.length&&!manual.has(id))row.addDropdown(d=>{const all=Array.from(new Set([profile.model,...choices].filter(Boolean)));if(!profile.model)d.addOption('','请选择模型');all.forEach(model=>{d.addOption(model,model);});d.addOption('__manual__','手动填写…').setValue(profile.model).setDisabled(p.serviceBusy).onChange(value=>{if(value==='__manual__'){manual.add(id);render();}else profile.model=value;});});
    else row.addText(t=>t.setValue(profile.model).setPlaceholder('模型名称').setDisabled(p.serviceBusy).onChange(v=>profile.model=v.trim()));
    row.addButton(b=>b.setButtonText('获取模型').setDisabled(p.serviceBusy||!!p.busyId).onClick(async()=>{
     p.serviceBusy=true;feedback.textContent='正在获取模型…';render();
     try{const found=await p.fetchModels(id,{...profile});models.set(id,found);manual.delete(id);feedback.textContent=found.length?`已获取 ${found.length} 个模型`:'服务没有返回模型，可手动填写';}catch(e){feedback.textContent=(e as Error).message;}finally{p.serviceBusy=false;render();}
    }));
    if(id!=='custom')new Setting(form).setName('服务地址').setDesc('已预填官方地址，通常无需修改').addText(t=>t.setValue(profile.baseUrl).setDisabled(p.serviceBusy).onChange(v=>profile.baseUrl=v.trim()));
   }
   new Setting(form).setName('配置').addButton(b=>b.setButtonText('保存并测试').setCta().setDisabled(p.serviceBusy||!!p.busyId).onClick(async()=>{
    p.serviceBusy=true;feedback.textContent='正在保存…';render();let saved=false;
    try{
     await p.saveService(id,{...profile});saved=true;summary.textContent=`当前服务：${services[id].name}`;
     if(!profile.secretName&&!profile.apiKey&&id!=='custom'&&id!=='deeplx'){feedback.textContent='已解除该服务的密钥关联，已保存的汉化仍可使用';return;}
     feedback.textContent='配置已保存，正在测试真实翻译…';const result=await p.testService(id,{...profile});feedback.textContent=`已保存，测试成功：${result}`;
    }catch(e){feedback.textContent=`${saved?'配置已保存，但测试失败':'保存失败'}：${(e as Error).message}`;}finally{p.serviceBusy=false;render();}
   }));
  };render();
 }
}
