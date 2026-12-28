// Where the app's server is. Two ways to open the app:
//   - from a container's own address: same origin, a cookie (nothing here does anything);
//   - from the one shared app page: <meta name="home"> holds the owner's server. It says which container an ID lives in
//     (POST /api/where); the app then talks to that container only, with a token, because a cookie can't cross sites.
export const HOME = document.querySelector('meta[name="home"]')?.content || "";
const KEY = "ugc-cloud-at";
let at = null; // { base, login, token, media }: media opens pictures and videos only, since it is part of their address
if (HOME) try { at = JSON.parse(localStorage.getItem(KEY)); } catch {}

export const signedInAt = () => at;
export function setAt(v) {
  at = v;
  if (v) localStorage.setItem(KEY, JSON.stringify(v)); else localStorage.removeItem(KEY);
}
export const server = (path, opt = {}) => fetch(at ? at.base + path : path, { credentials: "same-origin", ...opt, headers: { ...opt.headers, ...(at ? { authorization: "Bearer " + at.token } : {}) } });
export const media = (path, save = false) => (at ? `${at.base}${path}?k=${at.media}${save ? "&save=1" : ""}` : path);

const post = async (url, body) => {
  let r;
  try { r = await fetch(url, { method: "POST", headers: { "x-ugc": "1", "content-type": "application/json" }, body: JSON.stringify(body) }); }
  catch { throw new Error("Couldn't reach the app. Please check your internet and try again."); }
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(data.error || "Something went wrong. Please try again."), { status: r.status });
  return data;
};
export const where = (login) => post(HOME + "/api/where", { login });
// The container is asleep until this first visit, so the sign-in can take a few seconds.
export async function signInAt(login, password) {
  const { url } = await where(login);
  setAt({ base: url, login, ...(await post(url + "/api/login", { login, password, token: true })) });
}
