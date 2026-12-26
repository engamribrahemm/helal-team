export { Board } from "./board.js";

export default {
  fetch(request, env) {
    if (!new URL(request.url).pathname.startsWith("/api/")) return env.ASSETS.fetch(request);
    return env.BOARD.get(env.BOARD.idFromName("helal")).fetch(request);
  },
};
