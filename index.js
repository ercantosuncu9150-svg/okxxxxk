const express = require('express');
const { TelegramClient } = require('telegram');
const { StringSession } = require('telegram/sessions');
const { Api } = require('telegram/tl');
const { computeCheck } = require('telegram/Password');
const fs = require('fs');
const path = require('path');

const app = express();
app.use(express.json({ strict: false }));

const SELF_PING_INTERVAL = 25000;
const PORT = process.env.PORT || 3000;
const BASE_URL = process.env.BASE_URL || `http://localhost:${PORT}`;

const SESSION_FILE = path.join(__dirname, 'session.txt');
const AUTH_FILE = path.join(__dirname, 'auth.json');

function loadSession() {
  try { return fs.existsSync(SESSION_FILE) ? fs.readFileSync(SESSION_FILE, 'utf8').trim() : ''; } catch(e) { return ''; }
}
function saveSession(str) {
  try { fs.writeFileSync(SESSION_FILE, str, 'utf8'); } catch(e) { console.log('Session kaydedilemedi:', e); }
}

var auth = {
  apiId: 0, apiHash: '', phone: '', phoneCodeHash: '',
  client: null, connected: false, step: 'idle'
};

var state = {
  messages: [], chatId: '', running: false, logs: [],
  delay: 1000, typingDelay: 2000, prefix: '', usePrefix: false,
  stats: { sent: 0, errors: 0, loops: 0, deleted: 0 }
};

function addLog(msg, type) {
  type = type || 'info';
  state.logs.unshift({ msg: String(msg), type: type, time: new Date().toLocaleTimeString('tr-TR') });
  if (state.logs.length > 300) state.logs.pop();
  console.log(`[${type}] ${msg}`);
}

function sleep(ms) { return new Promise(function(r) { setTimeout(r, ms); }); }

async function selfPing() {
  try {
    await fetch(`${BASE_URL}/api/ping`);
  } catch(e) {}
}

setInterval(() => { selfPing(); }, SELF_PING_INTERVAL);

app.get('/api/ping', function(req, res) {
  res.json({ ok: true, running: state.running });
});

// Oturumu otomatik yükle ve bağlan
async function autoLogin() {
  var saved = loadSession();
  if (!saved) {
    addLog('Kayitli oturum bulunamadi, giris yapmalisiniz.', 'warn');
    return false;
  }
  
  try {
    var cfg = null;
    try { cfg = JSON.parse(fs.readFileSync(AUTH_FILE, 'utf8')); } catch(e) {}
    if (!cfg || !cfg.apiId || !cfg.apiHash) {
      addLog('API bilgileri bulunamadi.', 'warn');
      return false;
    }
    
    var client = new TelegramClient(new StringSession(saved), cfg.apiId, cfg.apiHash, { 
      connectionRetries: 5,
      useWSS: false
    });
    
    await client.connect();
    
    if (await client.isUserAuthorized()) {
      auth.client = client;
      auth.apiId = cfg.apiId;
      auth.apiHash = cfg.apiHash;
      auth.connected = true;
      auth.step = 'done';
      addLog('✅ Oturum otomatik yuklendi! Hesabiniza baglandi.', 'success');
      
      // Kaydedilmiş mesajları ve ayarları yükle
      try {
        var savedState = JSON.parse(fs.readFileSync(path.join(__dirname, 'state.json'), 'utf8'));
        if (savedState.messages) state.messages = savedState.messages;
        if (savedState.chatId) state.chatId = savedState.chatId;
        if (savedState.delay) state.delay = savedState.delay;
        if (savedState.typingDelay) state.typingDelay = savedState.typingDelay;
        if (savedState.prefix) state.prefix = savedState.prefix;
        if (savedState.usePrefix !== undefined) state.usePrefix = savedState.usePrefix;
        addLog('Kayitli ayarlar yuklendi. ' + state.messages.length + ' mesaj hazir.', 'info');
      } catch(e) {}
      
      return true;
    } else {
      addLog('Oturum gecersiz, tekrar giris yapin.', 'warn');
      return false;
    }
  } catch(e) {
    addLog('Oturum yuklenemedi: ' + e.message, 'error');
    return false;
  }
}

// Uygulama başladığında otomatik giriş dene
setTimeout(() => {
  autoLogin();
}, 1000);

function parseError(e) {
  var msg = e.message || String(e);
  var floodMatch = msg.match(/wait of (\d+) seconds/i) || msg.match(/FLOOD_WAIT_(\d+)/i);
  if (floodMatch) return '⏳ FloodWait: ' + floodMatch[1] + ' saniye bekleyin';
  if (msg.indexOf('PHONE_NUMBER_INVALID') !== -1) return '❌ Gecersiz telefon';
  if (msg.indexOf('API_ID_INVALID') !== -1) return '❌ Gecersiz API ID/Hash';
  return msg;
}

app.post('/api/auth/init', async function(req, res) {
  try {
    var apiId = parseInt(req.body.apiId);
    var apiHash = (req.body.apiHash || '').trim();
    var phone = (req.body.phone || '').trim();
    
    if (!apiId || !apiHash || !phone) {
      return res.json({ ok: false, error: 'Tum alanlar gerekli' });
    }
    
    if (auth.client) { 
      try { await auth.client.disconnect(); } catch(e) {} 
    }
    
    var client = new TelegramClient(new StringSession(''), apiId, apiHash, { connectionRetries: 3 });
    await client.connect();
    var result = await client.sendCode({ apiId: apiId, apiHash: apiHash }, phone);
    
    auth.client = client; 
    auth.apiId = apiId; 
    auth.apiHash = apiHash;
    auth.phone = phone; 
    auth.phoneCodeHash = result.phoneCodeHash;
    auth.step = 'code_sent';
    
    addLog('Dogrulama kodu gonderildi: ' + phone, 'info');
    res.json({ ok: true });
    
  } catch(e) {
    res.json({ ok: false, error: parseError(e) });
  }
});

app.post('/api/auth/verify', async function(req, res) {
  try {
    var code = (req.body.code || '').trim();
    if (!code) return res.json({ ok: false, error: 'Kodu girin' });
    if (auth.step !== 'code_sent') return res.json({ ok: false, error: 'Once telefon gonderin' });
    
    await auth.client.invoke(new Api.auth.SignIn({
      phoneNumber: auth.phone,
      phoneCodeHash: auth.phoneCodeHash,
      phoneCode: code
    }));
    
    var session = auth.client.session.save();
    saveSession(session);
    fs.writeFileSync(AUTH_FILE, JSON.stringify({ apiId: auth.apiId, apiHash: auth.apiHash }));
    auth.connected = true;
    auth.step = 'done';
    addLog('✅ Giris basarili! Oturum kaydedildi.', 'success');
    res.json({ ok: true });
    
  } catch(e) {
    var msg = e.message || e.errorMessage || '';
    if (msg.indexOf('SESSION_PASSWORD_NEEDED') !== -1) {
      auth.step = 'need_2fa';
      addLog('2FA sifresi gerekli', 'warn');
      res.json({ ok: true, need2fa: true });
    } else {
      res.json({ ok: false, error: parseError(e) });
    }
  }
});

app.post('/api/auth/2fa', async function(req, res) {
  try {
    var password = (req.body.password || '');
    if (!password) return res.json({ ok: false, error: '2FA sifresini girin' });
    
    var passwordSrp = await auth.client.invoke(new Api.account.GetPassword());
    var checkPassword = await computeCheck(passwordSrp, password);
    await auth.client.invoke(new Api.auth.CheckPassword({ password: checkPassword }));
    
    var session = auth.client.session.save();
    saveSession(session);
    fs.writeFileSync(AUTH_FILE, JSON.stringify({ apiId: auth.apiId, apiHash: auth.apiHash }));
    auth.connected = true;
    auth.step = 'done';
    addLog('✅ 2FA dogrulandi! Oturum kaydedildi.', 'success');
    res.json({ ok: true });
    
  } catch(e) {
    res.json({ ok: false, error: parseError(e) });
  }
});

app.post('/api/messages/set', function(req, res) {
  state.messages = req.body.messages.filter(function(m) { return m.trim() !== ''; });
  // Durumu kaydet
  fs.writeFileSync(path.join(__dirname, 'state.json'), JSON.stringify({
    messages: state.messages,
    chatId: state.chatId,
    delay: state.delay,
    typingDelay: state.typingDelay,
    prefix: state.prefix,
    usePrefix: state.usePrefix
  }));
  addLog(state.messages.length + ' mesaj kaydedildi', 'success');
  res.json({ ok: true });
});

app.post('/api/prefix/set', function(req, res) {
  state.prefix = (req.body.prefix || '').trim();
  state.usePrefix = req.body.usePrefix === true;
  // Durumu kaydet
  fs.writeFileSync(path.join(__dirname, 'state.json'), JSON.stringify({
    messages: state.messages,
    chatId: state.chatId,
    delay: state.delay,
    typingDelay: state.typingDelay,
    prefix: state.prefix,
    usePrefix: state.usePrefix
  }));
  addLog((state.usePrefix ? '✅ Etiket aktif: "' + state.prefix + '"' : '❌ Etiket kapali'), 'info');
  res.json({ ok: true });
});

app.post('/api/chatid/set', function(req, res) {
  state.chatId = (req.body.chatId || '').trim();
  fs.writeFileSync(path.join(__dirname, 'state.json'), JSON.stringify({
    messages: state.messages,
    chatId: state.chatId,
    delay: state.delay,
    typingDelay: state.typingDelay,
    prefix: state.prefix,
    usePrefix: state.usePrefix
  }));
  addLog('Hedef: ' + state.chatId, 'info');
  res.json({ ok: true });
});

app.post('/api/delay/set', function(req, res) {
  state.delay = Math.max(0, parseInt(req.body.delay) || 0);
  state.typingDelay = Math.max(0, parseInt(req.body.typingDelay) || 0);
  addLog('Gecikme: ' + state.delay + 'ms | Typing: ' + state.typingDelay + 'ms', 'info');
  res.json({ ok: true });
});

app.post('/api/start', function(req, res) {
  if (!auth.connected) return res.json({ ok: false, error: 'Once Telegram giris yapin' });
  if (state.running) return res.json({ ok: false, error: 'Zaten calisiyor' });
  if (!state.messages.length) return res.json({ ok: false, error: 'Mesaj ekleyin' });
  if (!state.chatId) return res.json({ ok: false, error: 'Chat ID girin' });
  state.running = true;
  state.stats = { sent: 0, errors: 0, loops: 0, deleted: state.stats.deleted || 0 };
  addLog('🚀 Spam basladi!', 'success');
  runSpam();
  res.json({ ok: true });
});

app.post('/api/stop', function(req, res) {
  state.running = false;
  addLog('⏹️ Spam durduruldu', 'warn');
  res.json({ ok: true });
});

// TÜM MESAJLARI SİL
app.post('/api/delete-all-messages', async function(req, res) {
  if (!auth.connected || !auth.client) {
    return res.json({ ok: false, error: 'Telegrama bagli degil' });
  }
  if (!state.chatId) {
    return res.json({ ok: false, error: 'Once Chat ID belirleyin' });
  }
  
  try {
    addLog('🗑️ Mesaj silme islemi basladi...', 'warn');
    
    var allDeleted = 0;
    var offset = 0;
    
    while (true) {
      var history = await auth.client.invoke(new Api.messages.GetHistory({
        peer: state.chatId,
        limit: 100,
        offsetId: offset,
        addOffset: 0
      }));
      
      var messages = history.messages;
      if (!messages || messages.length === 0) break;
      
      var msgIds = [];
      for (var i = 0; i < messages.length; i++) {
        var msg = messages[i];
        if (msg && msg.id && msg.out === true) { // out: true = bizim gönderdiğimiz
          msgIds.push(msg.id);
        }
      }
      
      if (msgIds.length > 0) {
        try {
          await auth.client.invoke(new Api.messages.DeleteMessages({
            id: msgIds,
            revoke: true
          }));
          allDeleted += msgIds.length;
          addLog(msgIds.length + ' mesaj silindi...', 'info');
          await sleep(1000);
        } catch(e) {
          addLog('Silme hatasi: ' + e.message, 'error');
        }
      }
      
      if (messages.length < 100) break;
      offset = messages[messages.length - 1].id;
      await sleep(500);
    }
    
    state.stats.deleted = (state.stats.deleted || 0) + allDeleted;
    addLog('✅ Toplam ' + allDeleted + ' mesaj silindi!', 'success');
    res.json({ ok: true, deleted: allDeleted });
    
  } catch(e) {
    addLog('Silme hatasi: ' + e.message, 'error');
    res.json({ ok: false, error: e.message });
  }
});

app.get('/api/state', function(req, res) {
  res.json({
    connected: auth.connected,
    authStep: auth.step,
    phone: auth.phone ? auth.phone.slice(0,5) + '****' : '',
    messages: state.messages,
    chatId: state.chatId,
    running: state.running,
    logs: state.logs.slice(0, 60),
    delay: state.delay,
    typingDelay: state.typingDelay,
    prefix: state.prefix || '',
    usePrefix: state.usePrefix || false,
    stats: state.stats
  });
});

async function runSpam() {
  while (state.running) {
    if (!auth.connected || !auth.client) { 
      addLog('Baglanti yok — bekliyor...', 'warn'); 
      await sleep(5000); 
      continue; 
    }
    if (!state.messages.length || !state.chatId) { 
      await sleep(3000); 
      continue; 
    }
    state.stats.loops++;
    
    for (var i = 0; i < state.messages.length; i++) {
      if (!state.running) return;
      var originalMsg = state.messages[i];
      
      // Etiket ekle (prefix)
      var msg = originalMsg;
      if (state.usePrefix && state.prefix) {
        msg = state.prefix + ' ' + originalMsg;
      }
      
      try {
        // Typing efekti
        try {
          await auth.client.invoke(new Api.messages.SetTyping({ 
            peer: state.chatId, 
            action: new Api.SendMessageTypingAction() 
          }));
        } catch(te) {}
        
        if (state.typingDelay > 0) await sleep(state.typingDelay);
        if (!state.running) return;
        
        await auth.client.sendMessage(state.chatId, { message: msg });
        state.stats.sent++;
        addLog('✓ ' + (state.usePrefix ? '[' + state.prefix + '] ' : '') + msg.substring(0, 35), 'success');
        
      } catch(e) {
        state.stats.errors++;
        addLog('✗ Hata: ' + (e.message || String(e)).substring(0, 50), 'error');
        
        var floodMatch = (e.message || String(e)).match(/FLOOD_WAIT_(\d+)/i);
        if (floodMatch) {
          var wait = parseInt(floodMatch[1]) * 1000;
          addLog('⏳ FloodWait ' + (wait/1000) + 'sn', 'warn');
          await sleep(wait);
        }
      }
      
      if (state.delay > 0 && state.running) await sleep(state.delay);
    }
  }
}

// HTML (kısaltılmış ve düzeltilmiş)
var HTML = '<!DOCTYPE html><html lang="tr"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1.0"><title>Wazer Spammer Lux</title>' +
'<style>*{margin:0;padding:0;box-sizing:border-box}body{font-family:system-ui,sans-serif;background:#050508;color:#e2e8f0}.hdr{text-align:center;padding:40px 20px}.badge{background:linear-gradient(135deg,#7c3aed20,#a855f710);border:1px solid #7c3aed40;border-radius:100px;padding:6px 16px;font-size:11px;display:inline-block;margin-bottom:16px;color:#a855f7}h1{font-size:48px;background:linear-gradient(135deg,#fff,#a855f7,#fbbf24);-webkit-background-clip:text;-webkit-text-fill-color:transparent}.sb{display:flex;justify-content:center;gap:20px;margin-top:20px}.st{text-align:center}.sv{font-size:24px;font-weight:800;background:linear-gradient(135deg,#a855f7,#fbbf24);-webkit-background-clip:text;-webkit-text-fill-color:transparent}.sl{font-size:10px;color:#64748b}.w{max-width:1100px;margin:0 auto;padding:0 20px 60px;display:grid;grid-template-columns:1fr 1fr;gap:16px}@media(max-width:768px){.w{grid-template-columns:1fr}}.c{background:#0d0d14;border:1px solid #1e1e30;border-radius:20px;padding:22px}.f{grid-column:1/-1}.ct{font-size:11px;font-weight:700;color:#64748b;margin-bottom:18px;display:flex;align-items:center;gap:8px}.ic{width:26px;height:26px;border-radius:8px;background:linear-gradient(135deg,#7c3aed50,#a855f730);display:flex;align-items:center;justify-content:center}input,textarea{width:100%;background:#12121e;border:1px solid #1e1e30;border-radius:11px;padding:11px 14px;color:#e2e8f0;outline:none}input:focus,textarea:focus{border-color:#7c3aed}.g2{display:grid;grid-template-columns:1fr 1fr;gap:8px}.g3{display:grid;grid-template-columns:1fr 1fr 1fr;gap:8px}.g4{display:grid;grid-template-columns:1fr auto;gap:8px}button{border:none;border-radius:11px;padding:11px 18px;font-weight:600;cursor:pointer}.bp{background:linear-gradient(135deg,#7c3aed,#a855f7);color:#fff}.bo{background:linear-gradient(135deg,#10b981,#059669);color:#fff}.br{background:#ef444420;color:#ef4444;border:1px solid #ef444430}.bdelete{background:linear-gradient(135deg,#dc2626,#ef4444);color:#fff}.bgo{width:100%;padding:16px;background:linear-gradient(135deg,#10b981,#059669);color:#fff;font-weight:800}.bsp{width:100%;padding:16px;background:linear-gradient(135deg,#ef4444,#dc2626);color:#fff;font-weight:800}.dot{display:inline-block;width:8px;height:8px;border-radius:50%;margin-right:8px;animation:pulse 2s infinite}.dr{background:#10b981}.ds{background:#64748b;animation:none}.dw{background:#f59e0b}@keyframes pulse{0%,100%{opacity:1}50%{opacity:.6}}.sbar{display:flex;align-items:center;gap:10px;padding:14px 18px;border-radius:12px;margin-bottom:14px;border:1px solid #1e1e30}.sbr{background:#10b98110;border-color:#10b98130}.sbs{background:#12121e}.lg{background:#12121e;border:1px solid #1e1e30;border-radius:13px;height:280px;overflow-y:auto;padding:10px;font-size:11px}.le{display:flex;gap:8px;padding:3px 7px}.lt{color:#64748b;font-size:10px}.ls{color:#10b981}.ler{color:#ef4444}.lw{color:#f59e0b}.li{color:#94a3b8}.dv{height:1px;background:#1e1e30;margin:14px 0}.lb{font-size:10px;font-weight:700;color:#64748b;margin-bottom:7px;display:block}.ht{font-size:11px;color:#64748b;margin-top:5px}.mc{background:#7c3aed20;border:1px solid #7c3aed30;border-radius:100px;padding:2px 10px;font-size:11px;color:#a855f7;margin-left:auto}.step{display:none}.step.active{display:flex;flex-direction:column;gap:10px}.tag{display:inline-flex;padding:3px 10px;font-size:11px;border-radius:6px}.tag-ok{background:#10b98120;color:#10b981}.tag-wa{background:#f59e0b20;color:#f59e0b}.tag-er{background:#ef444420;color:#ef4444}.switch{position:relative;display:inline-block;width:46px;height:24px}.switch input{opacity:0;width:0;height:0}.slider{position:absolute;cursor:pointer;top:0;left:0;right:0;bottom:0;background:#64748b;border-radius:24px}.slider:before{position:absolute;content:"";height:18px;width:18px;left:3px;bottom:3px;background:white;border-radius:50%}input:checked+.slider{background:#a855f7}input:checked+.slider:before{transform:translateX(22px)}</style></head><body>' +
'<div class="hdr"><div class="badge">⚡ Lux Userbot v4.0</div><h1>Wazer Spammer</h1>' +
'<div class="sb"><div class="st"><div class="sv" id="stS">0</div><div class="sl">Gonderildi</div></div>' +
'<div class="st"><div class="sv" id="stE">0</div><div class="sl">Hata</div></div>' +
'<div class="st"><div class="sv" id="stL">0</div><div class="sl">Dongu</div></div>' +
'<div class="st"><div class="sv" id="stD">0</div><div class="sl">Silinen</div></div></div></div>' +

'<div class="w">' +
'<div class="c f"><div class="ct"><div class="ic">🔑</div>Telegram Giris<div style="margin-left:auto" id="authTag"><span class="tag tag-er">Bagli Degil</span></div></div>' +
'<div class="step active" id="stepInit">' +
'<div class="ibox">ℹ️ API ID ve Hash: <a href="https://my.telegram.org" target="_blank">my.telegram.org</a></div>' +
'<div class="g3"><div><label class="lb">API ID</label><input type="number" id="apiId" placeholder="12345678" /></div>' +
'<div><label class="lb">API Hash</label><input type="text" id="apiHash" placeholder="abcdef123..." /></div>' +
'<div><label class="lb">Telefon</label><input type="tel" id="phone" placeholder="+905551234567" /></div></div>' +
'<button class="bo" onclick="sendCode()">📱 Kod Gonder</button></div>' +
'<div class="step" id="stepCode"><div class="sbar sbw"><div class="dot dw"></div><span>Kod gonderildi</span></div>' +
'<label class="lb">Kod</label><div class="ir"><input type="text" id="otpCode" placeholder="12345" maxlength="6" /><button class="bp" onclick="verifyCode()">Dogrula</button></div>' +
'<button class="br" onclick="backToInit()">← Geri</button></div>' +
'<div class="step" id="step2fa"><div class="sbar sbw"><div class="dot dw"></div><span>2FA gerekli</span></div>' +
'<label class="lb">2FA Sifresi</label><div class="ir"><input type="password" id="tfaPass" /><button class="bp" onclick="verify2fa()">Gir</button></div></div>' +
'<div class="step" id="stepDone"><div class="sbar sbr"><div class="dot dr"></div><span>Userbot aktif!</span></div></div></div>' +

'<div class="c"><div class="ct"><div class="ic">⚙️</div>Ayarlar</div>' +
'<label class="lb">Hedef Chat ID / @username</label><input type="text" id="cId" placeholder="-100xxx veya @username" />' +
'<div class="dv"></div><div class="g2"><div><label class="lb">Mesaj Gecikme (ms)</label><input type="number" id="dly" value="1000" /></div>' +
'<div><label class="lb">✏️ Typing (ms)</label><input type="number" id="tdly" value="2000" /></div></div>' +
'<div class="dv"></div><div class="g4"><div><label class="lb">📝 Mesaj Etiketi</label><input type="text" id="prefixInput" placeholder="@tag veya [MSG]" /></div>' +
'<div style="display:flex;align-items:center;gap:8px"><label class="switch"><input type="checkbox" id="prefixToggle"><span class="slider"></span></label><span style="font-size:12px" id="prefixStatus">Kapali</span></div></div>' +
'<div class="ht">Aktifse her mesajin basina eklenir</div>' +
'<div class="dv"></div><button class="bp" onclick="saveSettings()">💾 Kaydet</button></div>' +

'<div class="c f"><div class="ct"><div class="ic">💬</div>Mesaj Listesi<div class="mc" id="mc">0 mesaj</div></div>' +
'<textarea id="msgs" rows="5" placeholder="Mesaj 1&#10;Mesaj 2"></textarea>' +
'<div style="margin-top:8px;display:flex;gap:8px;"><button class="bp" onclick="saveMsgs()">📝 Kaydet</button>' +
'<button class="bdelete" onclick="deleteAllMessages()">🗑️ TUM MESAJLARI SIL</button></div>' +
'<div class="ht" style="color:#ef4444">⚠️ Sadece botun gonderdigi mesajlari siler</div></div>' +

'<div class="c"><div class="ct"><div class="ic">🚀</div>Kontrol</div>' +
'<div class="sbar sbs" id="sbar"><div class="dot ds" id="sdot"></div><span id="stxt">Durdu</span></div>' +
'<button class="bgo" id="btnGo" onclick="startSpam()">▶ BASLAT</button>' +
'<button class="bsp" id="btnSp" onclick="stopSpam()" style="display:none">⏹ DURDUR</button></div>' +

'<div class="c"><div class="ct"><div class="ic">📋</div>Loglar</div><div class="lg" id="logBox"></div></div></div>' +

'<script>' +
'async function req(p,b){try{var opts={method:"GET",headers:{"Content-Type":"application/json"}};if(b){opts.method="POST";opts.body=JSON.stringify(b);}var r=await fetch(p,opts);var t=await r.text();try{return JSON.parse(t);}catch(e){return{ok:false,error:t.substring(0,100)};}}catch(e){return{ok:false,error:e.message};}}' +
'function showStep(s){["stepInit","stepCode","step2fa","stepDone"].forEach(function(id){var el=document.getElementById(id);if(el)el.className="step"+(id===s?" active":"");});}' +
'function setTag(t,txt){var c={ok:"tag-ok",wa:"tag-wa",er:"tag-er"};document.getElementById("authTag").innerHTML="<span class=\\"tag "+(c[t]||"tag-er")+"\\">"+txt+"</span>";}' +
'async function sendCode(){var a=document.getElementById("apiId").value.trim(),h=document.getElementById("apiHash").value.trim(),p=document.getElementById("phone").value.trim();if(!a||!h||!p)return alert("Tum alanlari doldurun!");var btn=event.target;btn.textContent="Gonderiliyor...";btn.disabled=true;var r=await req("/api/auth/init",{apiId:parseInt(a),apiHash:h,phone:p});btn.textContent="Kod Gonder";btn.disabled=false;if(r.ok){showStep("stepCode");setTag("wa","Kod Bekleniyor");}else alert("Hata: "+r.error);}' +
'async function verifyCode(){var c=document.getElementById("otpCode").value.trim();if(!c)return;var btn=event.target;btn.disabled=true;var r=await req("/api/auth/verify",{code:c});btn.disabled=false;if(r.ok){if(r.need2fa){showStep("step2fa");setTag("wa","2FA Gerekli");}else{showStep("stepDone");setTag("ok","Bagli");}}else alert("Hata: "+r.error);}' +
'async function verify2fa(){var p=document.getElementById("tfaPass").value;if(!p)return;var btn=event.target;btn.disabled=true;var r=await req("/api/auth/2fa",{password:p});btn.disabled=false;if(r.ok){showStep("stepDone");setTag("ok","Bagli");}else alert("Hata: "+r.error);}' +
'function backToInit(){showStep("stepInit");setTag("er","Bagli Degil");}' +
'async function saveSettings(){var c=document.getElementById("cId").value.trim();if(!c)return alert("Chat ID girin!");await req("/api/chatid/set",{chatId:c});await req("/api/delay/set",{delay:parseInt(document.getElementById("dly").value)||0,typingDelay:parseInt(document.getElementById("tdly").value)||0});var prefix=document.getElementById("prefixInput").value.trim();var usePrefix=document.getElementById("prefixToggle").checked;await req("/api/prefix/set",{prefix:prefix,usePrefix:usePrefix});alert("Ayarlar kaydedildi!");}' +
'async function saveMsgs(){var raw=document.getElementById("msgs").value;var msgs=raw.split("\\n").filter(function(m){return m.trim()!=="";});if(!msgs.length)return alert("En az 1 mesaj!");var r=await req("/api/messages/set",{messages:msgs});if(r.ok){document.getElementById("mc").innerHTML=msgs.length+" mesaj";alert(msgs.length+" mesaj kaydedildi!");}}' +
'async function deleteAllMessages(){if(!confirm("⚠️ TUM MESAJLARI SIL? Bu islem geri alinamaz!"))return;var btn=event.target;btn.textContent="Siliniyor...";btn.disabled=true;var r=await req("/api/delete-all-messages",{});btn.textContent="🗑️ TUM MESAJLARI SIL";btn.disabled=false;if(r.ok){alert(r.deleted+" mesaj silindi!");refresh();}else alert("Hata: "+r.error);}' +
'async function startSpam(){var r=await req("/api/start",{});if(!r.ok)alert("Hata: "+r.error);refresh();}' +
'async function stopSpam(){await req("/api/stop",{});refresh();}' +
'function renderLogs(logs){var el=document.getElementById("logBox");if(!logs||!logs.length){el.innerHTML="<div class=\\"le li\\">Log bekleniyor...</div>";return;}var map={success:"ls",error:"ler",warn:"lw",info:"li"};var h="";for(var i=0;i<Math.min(logs.length,50);i++){var l=logs[i];h+="<div class=\\"le "+(map[l.type]||"li")+"\\"><span class=\\"lt\\">"+l.time+"</span><span>"+l.msg+"</span></div>";}el.innerHTML=h;}' +
'async function refresh(){try{var d=await req("/api/state");document.getElementById("stS").innerHTML=d.stats.sent.toLocaleString();document.getElementById("stE").innerHTML=d.stats.errors;document.getElementById("stL").innerHTML=d.stats.loops;document.getElementById("stD").innerHTML=(d.stats.deleted||0).toLocaleString();document.getElementById("mc").innerHTML=d.messages.length+" mesaj";if(d.prefix!==undefined){document.getElementById("prefixInput").value=d.prefix;document.getElementById("prefixToggle").checked=d.usePrefix;document.getElementById("prefixStatus").innerHTML=d.usePrefix?"Aktif: "+d.prefix:"Kapali";}renderLogs(d.logs);var run=d.running;document.getElementById("sdot").className="dot "+(run?"dr":"ds");document.getElementById("stxt").innerHTML=run?"Calisiyor":"Durdu";document.getElementById("sbar").className="sbar "+(run?"sbr":"sbs");document.getElementById("btnGo").style.display=run?"none":"block";document.getElementById("btnSp").style.display=run?"block":"none";if(d.connected&&d.authStep==="done"){showStep("stepDone");setTag("ok","Bagli "+(d.phone||""));}}catch(e){}}' +
'setInterval(refresh,2000);refresh();' +
'document.getElementById("prefixToggle").addEventListener("change",function(){document.getElementById("prefixStatus").innerHTML=this.checked?"Aktif: "+document.getElementById("prefixInput").value:"Kapali";});' +
'document.getElementById("msgs").addEventListener("input",function(){document.getElementById("mc").innerHTML=this.value.split("\\n").filter(function(m){return m.trim();}).length+" mesaj";});' +
'<\/script></body></html>';

app.get('/', function(req, res) {
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(HTML);
});

app.listen(PORT, function() {
  console.log('Wazer Spammer Lux -> http://localhost:' + PORT);
});