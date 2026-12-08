import express from "express";
import path from "path";
import { APP_VERSION, PUBLIC_DIR } from "./src/config.js";
import mapRouter from "./src/routes/map.js";
import fitRouter from "./src/routes/fit.js";
import keepRouter from "./src/routes/keep.js";
import codoonRouter from "./src/routes/codoon.js";
import uiBgRouter from "./src/routes/ui-bg.js";
import { createPhoneLocateRouter, listLanIps } from "./src/routes/phone-locate.js";

const app = express();
const phoneLocate = createPhoneLocateRouter(() => app);

app.use(express.json({ limit: "50mb" }));
app.use(express.urlencoded({ extended: true, limit: "50mb" }));

// CORS headers for local / mobile access
app.use((req, res, next) => {
  res.set("Access-Control-Allow-Origin", "*");
  res.set("Access-Control-Allow-Methods", "GET,POST,PUT,DELETE,OPTIONS");
  res.set("Access-Control-Allow-Headers", "Content-Type, Authorization");
  if (req.method === "OPTIONS") return res.sendStatus(204);
  next();
});

// Page routes
app.get("/draw", (_req, res) => {
  res.sendFile(path.join(PUBLIC_DIR, "draw.html"));
});

app.get("/", (_req, res) => {
  res.sendFile(path.join(PUBLIC_DIR, "index.html"));
});

app.get("/api/app-version", (_req, res) => {
  res.json({ version: APP_VERSION });
});

// Static assets
app.use(express.static(PUBLIC_DIR));

// Feature API routers
app.use(phoneLocate.router);
app.use(mapRouter);
app.use(fitRouter);
app.use(keepRouter);
app.use(codoonRouter);
app.use(uiBgRouter);

const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || "0.0.0.0";

const server = app.listen(PORT, HOST, () => {
  const lanIp = listLanIps()[0]?.ip;
  const lanHint = lanIp && lanIp !== "127.0.0.1" ? ` | 局域网: http://${lanIp}:${PORT}` : "";
  console.log(`[FitTool] 服务已启动: http://127.0.0.1:${PORT}${lanHint} (v${APP_VERSION})`);
});

export { app, server };
