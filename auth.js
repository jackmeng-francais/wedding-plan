/* 登录门：用密码派生密钥解密 data.enc.js，解密成功后才加载 app.js。
 * 同一把密钥也用于加密"上传到云端的数据"和"给未婚妻的连接链接"。 */
(function () {
  "use strict";

  const USERS = ["77", "88"];
  const REMEMBER_KEY = "wedding_auth_remember_v2";

  const gate = document.getElementById("loginGate");
  const form = document.getElementById("loginForm");
  const userInput = document.getElementById("loginUser");
  const pwInput = document.getElementById("loginPw");
  const errEl = document.getElementById("loginError");
  const submitBtn = document.getElementById("loginSubmit");
  const logoutBtn = document.getElementById("logoutBtn");
  const showPw = document.getElementById("loginShowPw");

  const enc = window.WEDDING_ENC;
  let appLoaded = false;

  const b64ToBytes = (b64) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
  function bytesToB64(buf) {
    const bytes = new Uint8Array(buf);
    let bin = "";
    for (let i = 0; i < bytes.length; i += 0x8000) {
      bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    }
    return btoa(bin);
  }

  async function deriveKey(password) {
    const base = await crypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveKey"]);
    return crypto.subtle.deriveKey(
      { name: "PBKDF2", salt: b64ToBytes(enc.salt), iterations: enc.iter, hash: "SHA-256" },
      base,
      { name: "AES-GCM", length: 256 },
      true,
      ["encrypt", "decrypt"]
    );
  }

  async function decryptInitial(key) {
    const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: b64ToBytes(enc.iv) }, key, b64ToBytes(enc.ct));
    return JSON.parse(new TextDecoder().decode(plain));
  }

  function exposeCrypto(key) {
    window.WEDDING_CRYPTO = {
      async encrypt(obj) {
        const iv = crypto.getRandomValues(new Uint8Array(12));
        const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, new TextEncoder().encode(JSON.stringify(obj)));
        return { iv: bytesToB64(iv), ct: bytesToB64(ct) };
      },
      async decrypt(wrap) {
        const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: b64ToBytes(wrap.iv) }, key, b64ToBytes(wrap.ct));
        return JSON.parse(new TextDecoder().decode(plain));
      }
    };
  }

  function startApp(data, key) {
    if (appLoaded) return;
    appLoaded = true;
    window.WEDDING_DEFAULT_DATA = data;
    exposeCrypto(key);
    document.body.classList.remove("locked");
    gate.hidden = true;
    const s = document.createElement("script");
    s.src = "./app.js";
    document.body.appendChild(s);
  }

  function showError(msg) {
    errEl.textContent = msg;
    errEl.hidden = !msg;
  }

  async function tryRemembered() {
    try {
      const raw = localStorage.getItem(REMEMBER_KEY);
      if (!raw) return false;
      const saved = JSON.parse(raw);
      if (!USERS.includes(saved.user) || saved.salt !== enc.salt) throw new Error("stale");
      const key = await crypto.subtle.importKey("raw", b64ToBytes(saved.key), { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
      startApp(await decryptInitial(key), key);
      return true;
    } catch (e) {
      localStorage.removeItem(REMEMBER_KEY);
      return false;
    }
  }

  async function onSubmit(e) {
    e.preventDefault();
    showError("");
    const user = userInput.value.trim();
    const pw = pwInput.value;
    submitBtn.disabled = true;
    submitBtn.textContent = "验证中…";
    try {
      const key = await deriveKey(pw);
      const data = await decryptInitial(key);
      if (!USERS.includes(user)) throw new Error("bad-user");
      if (document.getElementById("loginRemember").checked) {
        const raw = await crypto.subtle.exportKey("raw", key);
        localStorage.setItem(REMEMBER_KEY, JSON.stringify({ user, salt: enc.salt, key: bytesToB64(raw) }));
      }
      startApp(data, key);
    } catch (err) {
      showError("用户名或密码不正确");
      pwInput.select();
      await new Promise((r) => setTimeout(r, 800));
    } finally {
      submitBtn.disabled = false;
      submitBtn.textContent = "登录";
    }
  }

  function boot() {
    if (!enc) {
      showError("数据文件缺失（data.enc.js）");
      return;
    }
    if (!window.crypto || !crypto.subtle) {
      showError("当前环境不支持安全登录，请使用 https 地址（GitHub/Cloudflare Pages 均可）打开");
      submitBtn.disabled = true;
      return;
    }
    form.addEventListener("submit", onSubmit);
    showPw.addEventListener("change", () => { pwInput.type = showPw.checked ? "text" : "password"; });
    logoutBtn.addEventListener("click", () => {
      localStorage.removeItem(REMEMBER_KEY);
      location.reload();
    });
    tryRemembered().then((ok) => { if (!ok) userInput.focus(); });
  }

  boot();
})();
