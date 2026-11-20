// ---------- 登录状态 ----------
// R2 拆文件：从 app.js 搬出。这里只保留**不依赖任何应用状态**的两件东西：
// token / 用户名的读写（localStorage 的单一来源）与登录页模式切换文案。
//
// showLogin / submitLogin / setWho 没有搬：它们要清对话、断事件流、复位流式状态、
// 重拉列表，这些副作用在本文件里是 10+ 个全局。硬搬要么把全局换一种方式依赖，
// 要么先引入一个控制器——那是后续批次的事（见 docs 里 R2 的分批表）。
// 现在就搬，只会得到"换了位置的全局变量"，这正是本步要避免的。

const Auth = (() => {
  let token = localStorage.getItem("auth_token") || "";
  let owner = localStorage.getItem("auth_username") || "";
  let mode = "login";          // "login" | "register"

  /** 鉴权请求头：token 为空时返回空对象（api() 会拼进 fetch 头）。 */
  function headers() {
    return token ? { Authorization: `Bearer ${token}` } : {};
  }

  /** 写入登录结果（成功登录后调用）。 */
  function adopt(nextToken, nextOwner) {
    token = nextToken || "";
    owner = nextOwner || "";
    if (token) localStorage.setItem("auth_token", token);
    if (owner) localStorage.setItem("auth_username", owner);
  }

  /** 只更新用户名（"我"的昵称变更 / 服务端回包）。 */
  function setOwner(name) {
    owner = name || "";
    if (owner) localStorage.setItem("auth_username", owner);
    else localStorage.removeItem("auth_username");
    return owner;
  }

  /** 本地登出：清 token 与用户名。**不做任何 UI 副作用**（那些仍归 app.js）。 */
  function clear() {
    token = "";
    owner = "";
    localStorage.removeItem("auth_token");
    localStorage.removeItem("auth_username");
  }

  /**
   * 登录页模式切换：改模块内状态并返回要写进按钮的文案。
   * "点了切换按钮 → 两个按钮文案都变"这条规则从 UI 里独立出来，可直接单测。
   */
  function setMode(next) {
    mode = next === "register" ? "register" : "login";
    if (typeof self !== "undefined") self.loginMode = mode;   // 与 app.js 的旧全局保持同步
    return {
      mode,
      modeLabel: mode === "login" ? "没有账号？点此注册" : "已有账号？点此登录",
      submitLabel: mode === "login" ? "登录" : "注册并进入",
    };
  }

  /** 当前模式（提交登录时要拼进 /api/auth/<mode>）。 */
  const getMode = () => mode;
  /** 当前登录者（排队消息的 owner 归属判断用）。 */
  const getOwner = () => owner;
  const getToken = () => token;

  return { headers, adopt, setOwner, clear, setMode, getMode, getOwner, getToken };
})();

if (typeof module === "object" && module.exports) module.exports = { Auth };
else if (typeof self !== "undefined") self.Auth = Auth;
