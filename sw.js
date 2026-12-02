importScripts('./data/word-audio.js');
const CACHE='spektrum-a1-shell-2-11-11';
const SHELL=['./','./index.html','./styles.css','./app.js','./state-sync.js','./data/content.js','./data/study-banks.js','./data/word-audio.js','./vendor/mespeak/german-worker.js','./manifest.webmanifest','./assets/icon-192.png','./assets/icon-512.png',...Array.from(recordedGermanWords,recordedWordPath)];
self.addEventListener('install',event=>event.waitUntil(caches.open(CACHE).then(cache=>cache.addAll(SHELL))));
self.addEventListener('activate',event=>event.waitUntil(caches.keys().then(keys=>Promise.all(keys.filter(key=>key.startsWith('spektrum-a1-shell-')&&key!==CACHE).map(key=>caches.delete(key))))));
self.addEventListener('fetch',event=>{
  const request=event.request,url=new URL(request.url);
  // Progress requests and external sync APIs must always reach the network.
  if(request.method!=='GET'||url.origin!==location.origin||url.search||url.pathname.endsWith('/data/user-progress.json'))return;
  event.respondWith(caches.open(CACHE).then(async cache=>{
    const cached=await cache.match(request);
    if(cached){
      // Some media players probe a WAV with a byte range before they start playback.
      const range=request.headers.get('range');
      if(range&&url.pathname.includes('/assets/pronunciation/')){
        const match=/^bytes=(\d*)-(\d*)$/.exec(range);
        if(match&&(match[1]||match[2])){
          const blob=await cached.blob(),size=blob.size;
          const start=match[1]?Number(match[1]):Math.max(0,size-Number(match[2]));
          const end=match[1]&&match[2]?Math.min(Number(match[2]),size-1):size-1;
          if(start>end)return new Response(null,{status:416,headers:{'Content-Range':'bytes */'+size}});
          return new Response(blob.slice(start,end+1),{status:206,headers:{
            'Content-Range':`bytes ${start}-${end}/${size}`,'Content-Length':String(end-start+1),'Content-Type':'audio/wav','Accept-Ranges':'bytes'
          }});
        }
      }
      return cached;
    }
    const response=await fetch(request);
    if(response.ok&&response.status===200){
      event.waitUntil(cache.put(request,response.clone()).catch(()=>{}));
    }
    return response;
  }));
});
