// ==UserScript==
// @name         拾片 PC
// @namespace    shippin.public.video
// @version      1.2.2
// @description  在 X/Twitter 推文操作栏一键下载全部公开 MP4，优先最高可用画质。
// @match        https://x.com/*
// @match        https://www.x.com/*
// @match        https://twitter.com/*
// @match        https://www.twitter.com/*
// @match        https://mobile.twitter.com/*
// @grant        GM_xmlhttpRequest
// @grant        GM_download
// @grant        GM_registerMenuCommand
// @connect      api.fxtwitter.com
// @connect      video.twimg.com
// @run-at       document-idle
// @noframes
// ==/UserScript==
(() => {
  'use strict';

  // Only public numeric status IDs are sent to FxTwitter.
  const ID = /^\d{2,20}$/;
  const API = 'https://api.fxtwitter.com/2/status/';
  const ARTICLE = 'article, [data-testid="tweet"], [role="article"], [data-testid="cellInnerDiv"]';
  // X also puts role="link" on ordinary timestamp anchors. Exclude quote cards,
  // not normal <a role="link"> elements, or no timeline IDs can be found.
  const QUOTE = '[data-testid="quoteTweet"], [data-testid="card.wrapper"], [role="link"]:not(a)';
  const BUTTON = 'button[data-shippin-pc]';
  const jobs = new Map();

  function postID(input) {
    const match = String(input).match(/(?:^|[\s（(【<「“"'：:])(?:https?:\/\/)?(?:(?:www|mobile|m)\.)?(?:x\.com|twitter\.com)\/(?:(?:[a-z0-9_]{1,30}|i\/web)\/)?status(?:es)?\/([0-9]{2,20})(?=$|[\/?#\s）)】>」，。！、”"'.,!])/i);
    return match ? match[1] : '';
  }

  function safeMP4(url) {
    if (typeof url !== 'string' ||
        !/^https:\/\/video\.twimg\.com\/[a-z0-9_\/.%-]+\.mp4(?:\?[^\s#\\]*)?$/i.test(url)) return false;
    try {
      const u = new URL(url);
      return u.origin === 'https://video.twimg.com' && !u.username && !u.password &&
        /\.mp4$/i.test(u.pathname);
    } catch (_) { return false; }
  }

  const array = x => Array.isArray(x) ? x : [];
  const number = x => Number.isFinite(Number(x)) && Number(x) > 0 ? Number(x) : 0;

  function videoOptions(video) {
    const options = new Map();
    function add(item) {
      if (!item || !safeMP4(item.url) ||
          (item.container && item.container !== 'mp4') ||
          (item.content_type && item.content_type !== 'video/mp4')) return;
      const dims = new URL(item.url).pathname.match(/\/(\d{2,5})x(\d{2,5})\//);
      const width = number(dims ? dims[1] : item.width || item.size?.width);
      const height = number(dims ? dims[2] : item.height || item.size?.height);
      const bitrate = number(item.bitrate || item.bit_rate);
      const option = {url:item.url, pixels:width * height, bitrate};
      const prev = options.get(item.url);
      if (!prev || option.pixels > prev.pixels ||
          (option.pixels === prev.pixels && bitrate > prev.bitrate)) options.set(item.url, option);
    }
    [...array(video.formats), ...array(video.variants),
      ...array(video.video_info?.variants)].forEach(add);
    add(video);
    return [...options.values()].sort((a,b) => b.pixels-a.pixels || b.bitrate-a.bitrate);
  }

  function isUnavailable(post) {
    return !post || post.type === 'tombstone' || post.protected === true ||
      post.author?.protected === true || post.user?.protected === true ||
      post.author?.is_protected === true;
  }

  function clipsFrom(post) {
    if (isUnavailable(post)) return [];
    const m = post.media;
    if (!m) return [];
    const videos = array(m.videos).length ? m.videos :
      array(m.all).filter(v => v && ['video','gif','animated_gif'].includes(v.type));
    return videos.filter(v => v && (!v.type || ['video','gif','animated_gif'].includes(v.type)))
      .map(videoOptions).filter(options => options.length);
  }

  function resolvePost(body, id) {
    let data;
    try { data = JSON.parse(body); }
    catch (_) { throw Error('FxTwitter 返回异常数据。'); }
    if (!data || typeof data !== 'object') throw Error('FxTwitter 返回格式异常。');
    if (data.code != null && Number(data.code) !== 200) throw Error('推文无法解析，可能已删除或不可公开访问。');
    const post = data.status || data.tweet;
    if (isUnavailable(post)) throw Error('推文不存在或不可公开访问。');
    if (String(post.id) !== id) throw Error('解析结果与推文编号不匹配。');
    const main = clipsFrom(post);
    const clips = main.length ? main : clipsFrom(post.quote);
    if (!clips.length) throw Error('未找到可直接下载的 MP4 视频。直播、外链和 HLS 流暂不支持。');
    // Each distinct media item is downloaded at most once.
    const seen = new Set();
    return clips.filter(c => {
      if (seen.has(c[0].url)) return false;
      seen.add(c[0].url);
      return true;
    });
  }

  // Deny redirects, send no cookies, and check final URL independently.
  function request(url, type, timeout, onProgress) {
    return new Promise((resolve, reject) => {
      let handle, timer, settled = false;
      const finish = (callback, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        callback(value);
      };
      const fail = message => finish(reject, Error(message));
      timer = setTimeout(() => {
        fail('网络请求超时。');
        try { handle?.abort(); } catch (_) {}
      }, timeout);
      try {
        handle = GM_xmlhttpRequest({
          method:'GET', url, responseType:type, timeout,
          anonymous:true, redirect:'error',
          headers:{Accept:type === 'blob' ? 'video/mp4, application/octet-stream' : 'application/json'},
          onload:r => {
            try {
              if (!r.finalUrl || new URL(r.finalUrl).href !== new URL(url).href)
                throw Error('检测到非预期的响应地址。');
              finish(resolve, r);
            } catch (e) { finish(reject, e); }
          },
          onerror:() => fail('网络连接失败。'),
          onabort:() => fail('请求已取消。'),
          ontimeout:() => fail('网络请求超时。'),
          onprogress:e => { if (!settled && onProgress) onProgress(e); }
        });
      } catch (e) { finish(reject, e); }
    });
  }

  async function getClips(id) {
    if (!ID.test(id)) throw Error('无法识别推文编号。请粘贴完整推文链接。');
    let r;
    try { r = await request(API + id, 'text', 22000); }
    catch (e) { throw Error('连接 FxTwitter 失败：' + e.message); }
    if (r.status === 429) throw Error('解析请求过多，请稍后重试。');
    if ([401,403,404,410].includes(r.status)) throw Error('这条推文不可访问，请确认其仍然公开。');
    if (r.status !== 200) throw Error('FxTwitter 暂时不可用（HTTP ' + r.status + '）。');
    return resolvePost(r.responseText ?? r.response, id);
  }

  async function fetchVideo(url, progress) {
    if (!safeMP4(url)) throw Error('不安全的视频地址。');
    const r = await request(url, 'blob', 300000, progress);
    if (r.status !== 200) throw Error('视频响应异常（HTTP ' + r.status + '）。');
    const blob = r.response;
    const header = /^content-type:\s*([^\r\n]+)/im.exec(r.responseHeaders || '')?.[1];
    const mime = (header || blob?.type || '').split(';')[0].trim().toLowerCase();
    if (mime && !['video/mp4','application/octet-stream'].includes(mime))
      throw Error('服务返回的不是 MP4 视频。');
    if (!blob || typeof blob.slice !== 'function' || blob.size < 12)
      throw Error('视频文件为空或损坏。');
    // Check ISO Base Media File Format header (MP4 normally begins with ftyp).
    const bytes = new Uint8Array(await blob.slice(0,12).arrayBuffer());
    if (String.fromCharCode(...bytes.slice(4,8)) !== 'ftyp')
      throw Error('文件头未通过 MP4 校验。');
    return blob;
  }

  function saveVideo(blob, name) {
    return new Promise((resolve,reject) => {
      // Modern Tampermonkey supports passing a verified Blob directly (5.4.6226+).
      try {
        GM_download({
          url:blob, name, saveAs:false, conflictAction:'uniquify',
          onload:resolve,
          onerror:e => reject(Error('保存失败（' + (e?.error || '下载被阻止') +
            '）。请检查油猴下载权限、MP4 白名单和浏览器设置。')),
          ontimeout:() => reject(Error('保存超时。'))
        });
      } catch (e) { reject(Error('无法保存视频，请升级 Tampermonkey 并启用下载权限。')); }
    });
  }

  function state(id, label, busy, detail = '') {
    jobs.set(id, {label,busy,detail});
    document.querySelectorAll(BUTTON).forEach(btn => {
      if (btn.dataset.postId === id) paint(btn);
    });
  }

  async function run(id) {
    if (!ID.test(id)) { alert('拾片 PC：无法识别推文链接。'); return; }
    if (jobs.get(id)?.busy) return;
    state(id,'解析中…',true);
    let result;
    try {
      const clips = await getClips(id);
      const failures = [];
      let completed = 0, saved = new Set();
      for (let i=0; i<clips.length; i++) {
        let lastError = '未知错误', blob, selected;
        for (const [j,option] of clips[i].entries()) {
          if (saved.has(option.url)) { selected=option.url; break; }
          const prefix = (i+1) + '/' + clips.length + (j ? ' 降级' : '');
          state(id,'下载 '+prefix,true);
          try {
            blob = await fetchVideo(option.url, e => {
              if (e.lengthComputable && e.total > 0)
                state(id,prefix+' '+Math.floor(e.loaded/e.total*100)+'%',true);
            });
            selected=option.url;
            break;
          } catch (e) { lastError=e.message; }
        }
        if (selected && saved.has(selected)) { completed++; continue; }
        if (!blob) { failures.push('第 '+(i+1)+' 段：'+lastError); continue; }
        try {
          state(id,'保存 '+(i+1)+'/'+clips.length,true);
          await saveVideo(blob,'X-'+id+'-'+String(i+1).padStart(2,'0')+'.mp4');
          saved.add(selected);
          completed++;
        } catch (e) { failures.push('第 '+(i+1)+' 段：'+e.message); }
      }
      result = failures.length
        ? {label:'失败 '+failures.length+' 段',detail:'成功 '+completed+'/'+clips.length+' 段。\n'+failures.join('\n')}
        : {label:'已下载 '+completed+' 段',detail:''};
    } catch (e) { result={label:'下载失败',detail:e.message || '请重试。'}; }
    state(id,result.label,false,result.detail);
    if (result.detail) alert('拾片 PC\n'+result.detail);
    else if (!document.querySelector(BUTTON+'[data-post-id="'+id+'"]')) alert('拾片 PC：'+result.label);
    const done = jobs.get(id);
    setTimeout(() => {
      if (jobs.get(id) !== done) return;
      jobs.delete(id);
      document.querySelectorAll(BUTTON).forEach(btn => {
        if (btn.dataset.postId === id) paint(btn);
      });
    },6000);
  }

  // Discover the action bar first, independently of the tag used for a tweet.
  const ACTION_CONTROL = 'button, [role="button"], [data-testid="reply"], [data-testid="retweet"], [data-testid="unretweet"], [data-testid="like"], [data-testid="unlike"], [data-testid="bookmark"], [data-testid="removeBookmark"]';
  const PRIMARY_ACTIONS = new Set(['reply','repost','like','bookmark','share']);
  function actionKind(node) {
    const t=(node.getAttribute('data-testid') || '').toLowerCase();
    if (t==='reply') return 'reply';
    if (t==='retweet' || t==='unretweet') return 'repost';
    if (t==='like' || t==='unlike') return 'like';
    if (t==='bookmark' || t==='removebookmark') return 'bookmark';
    const label=(node.getAttribute('aria-label') || '').trim().toLowerCase();
    if (/\b(?:reply|replies)\b|回复/.test(label)) return 'reply';
    if (/\b(?:repost|reposts|retweet|retweets)\b|转帖|转发|轉發|轉帖/.test(label)) return 'repost';
    if (/\b(?:like|likes|unlike)\b|点赞|取消赞|喜欢|喜歡|讚/.test(label)) return 'like';
    if (/\b(?:bookmark|bookmarks)\b|书签|書籤/.test(label)) return 'bookmark';
    if (/\bshare\b|分享/.test(label)) return 'share';
    return '';
  }

  function actionKinds(root) {
    return new Set([...root.querySelectorAll(ACTION_CONTROL)].map(actionKind).filter(k=>PRIMARY_ACTIONS.has(k)));
  }

  function discoverGroups() {
    const found=new Set();
    // Standard action bar; also works on non-article containers.
    for(const group of document.querySelectorAll('[role="group"]')) {
      if (actionKinds(group).size>=2) found.add(group);
    }
    // Alternate layouts omit role=group. Find the smallest enclosing row
    // with several distinct engagement controls, not a whole timeline.
    for(const node of document.querySelectorAll(ACTION_CONTROL)) {
      if(!actionKind(node) || [...found].some(g=>g.contains(node))) continue;
      let p=node.parentElement;
      for(let i=0;p && p!==document.body && i<6;i++,p=p.parentElement) {
        if (p.matches(ARTICLE) || p.matches('main, [role="main"]')) break;
        if(actionKinds(p).size>=3) { found.add(p); break; }
      }
    }
    const groups=[...found].filter(g=>!g.closest('[data-testid="quoteTweet"], [data-testid="card.wrapper"]'));
    return groups.filter(g=>!groups.some(other=>other!==g && g.contains(other)));
  }

  function isOwnLink(a, root) {
    if(!a || !root.contains(a)) return false;
    const card=a.closest(QUOTE);
    return !card || !root.contains(card);
  }

  function canonicalID(a) {
    if (!a) return '';
    try {
      const u=new URL(a.href,location.href);
      // A permalink, not a media subpage or unrelated status URL.
      if (!/\/status(?:es)?\/[0-9]{2,20}\/?$/.test(u.pathname)) return '';
      return postID(u.href);
    } catch (_) {return '';}
  }

  function tweetIDs(root) {
    const ids=new Set();
    // Timestamp anchors are the safest source of the actual tweet ID.
    for(const time of root.querySelectorAll('time')) {
      const a=time.closest('a[href]');
      if(isOwnLink(a,root)) {const id=canonicalID(a);if(id)ids.add(id);}
    }
    // Some X layouts render a short timestamp without a time element.
    for(const a of root.querySelectorAll('[data-testid="User-Name"] a[href], a[href*="/status/"]')) {
      if(!isOwnLink(a,root))continue;
      const header=a.closest('[data-testid="User-Name"]');
      const label=(a.textContent || '').trim();
      const timestamp=/^(?:\d+\s*(?:s|m|h|d|sec|min|hr|day(?:s)?|秒(?:钟)?|分钟|分鐘|小[时時]|天)(?:\s*(?:前|ago))?|\d{1,2}月\d{1,2}日|\d{4}年\d{1,2}月\d{1,2}日|(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+\d{1,2}(?:,\s*\d{4})?)$/i.test(label);
      if((header && root.contains(header)) || timestamp) {
        const id=canonicalID(a);if(id)ids.add(id);
      }
    }
    return ids;
  }

  function resolveGroup(group, groups) {
    // Ascend only until one unambiguous tweet permalink and its bar share a
    // container. Never climb into a container with a second action bar.
    for(let root=group.parentElement,i=0;root && root!==document.body && i<16;root=root.parentElement,i++) {
      if(root.matches('main, [role="main"]'))break;
      if(groups.some(other=>other!==group && root.contains(other)))break;
      // Exclude quoted content inside the actual tweet.
      const ids=tweetIDs(root);
      if(ids.size===1)return [...ids][0];
      if(ids.size>1)break;
      // A cell or tweet boundary must not be crossed to find another ID.
      if(root.matches(ARTICLE))break;
    }
    return '';
  }

  function discover() {
    const groups=discoverGroups();
    const pairs=groups.map(group=>({group,id:resolveGroup(group,groups)})).filter(p=>p.id);
    return {groups,pairs};
  }

  function paint(btn) {
    const s = jobs.get(btn.dataset.postId);
    const label = s?.label || '下载';
    if (btn.lastElementChild.textContent !== label) btn.lastElementChild.textContent = label;
    btn.disabled=!!s?.busy;
    btn.title=s?.detail || (s ? s.label : '拾片 PC：下载全部公开视频（最高可用画质）');
    btn.setAttribute('aria-label', '拾片 PC：'+label);
  }

  function makeButton() {
    const btn=document.createElement('button');
    btn.type='button';
    btn.dataset.shippinPc='1';
    const icon=document.createElement('span');
    icon.textContent='↓';
    icon.setAttribute('aria-hidden','true');
    const label=document.createElement('span');
    btn.append(icon,label);
    btn.addEventListener('click', e => {
      e.preventDefault();
      e.stopPropagation();
      // Re-read ID because X can reuse article elements during scrolling.
      const {groups,pairs}=discover();
      const pair=pairs.find(p=>p.group.contains(btn));
      const id=pair?.id || '';
      if (id) run(id);
      else alert('拾片 PC：无法识别这条推文，请打开推文详情后重试。');
    });
    return btn;
  }

  function scan() {
    const {pairs}=discover();
    const valid=new Set();
    for (const {group,id} of pairs) {
      let btn=group.querySelector(BUTTON);
      if (!btn) { btn=makeButton();group.append(btn); }
      if (btn.dataset.postId!==id) btn.dataset.postId=id;
      paint(btn);valid.add(btn);
    }
    for(const btn of document.querySelectorAll(BUTTON)) if(!valid.has(btn))btn.remove();
  }

  const style=document.createElement('style');
  style.textContent=`
    button[data-shippin-pc] {
      display:inline-flex; align-items:center; justify-content:center; gap:4px;
      border:0; border-radius:999px; color:inherit; background:transparent;
      font:inherit; font-size:12px; padding:5px 7px; min-height:30px;
      cursor:pointer; white-space:nowrap; flex-shrink:0;
    }
    button[data-shippin-pc] > span:first-child {font-size:19px; line-height:1; font-weight:600;}
    button[data-shippin-pc]:hover:not(:disabled),
    button[data-shippin-pc]:focus-visible {color:#1d9bf0;background:#1d9bf01a;}
    button[data-shippin-pc]:disabled {cursor:wait; opacity:.75;}
  `;
  document.head.append(style);
  let timer=null;
  const queueScan=() => {
    if (timer !== null) return;
    timer=setTimeout(() => {timer=null;scan();},150);
  };
  new MutationObserver(queueScan).observe(document.body,{
    childList:true,subtree:true,attributes:true,attributeFilter:['href','data-testid','role']
  });
  GM_registerMenuCommand('拾片 PC：粘贴推文链接下载', () => {
    const input=prompt('请输入公开 X/Twitter 推文链接',location.href);
    if (input) run(postID(input));
  });
  GM_registerMenuCommand('拾片 PC：运行诊断', () => {
    scan();
    const {groups,pairs}=discover();
    const count=sel=>document.querySelectorAll(sel).length;
    alert('拾片 PC 1.2.2 已运行\narticle 标签：'+count('article')+
      '\n推文标记：'+count('[data-testid="tweet"], [role="article"]')+
      '\n时间线单元：'+count('[data-testid="cellInnerDiv"]')+
      '\n时间标签：'+count('time')+
      '\n推文链接：'+count('a[href*="/status/"]')+
      '\n角色操作组：'+count('[role="group"]')+
      '\n识别操作栏：'+groups.length+
      '\n识别推文：'+pairs.length+
      '\n下载按钮：'+count(BUTTON));
  });
  scan();
})();
