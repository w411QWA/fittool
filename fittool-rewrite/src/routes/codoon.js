import express from "express";
import { CODOON_AUTH_FILE } from "../config.js";
import { login, refreshToken, readAuth, writeAuth, uploadOne } from "../integrations/codoon.js";

const router = express.Router();

router.post("/api/codoon/login", async (req, res) => {
  try {
    const { phone, password } = req.body || {};
    const auth = await login(phone, password);
    try {
      writeAuth(CODOON_AUTH_FILE, {
        phone: String(phone || ""),
        password: String(password || ""),
        refresh_token: auth.refreshToken,
        user_id: auth.uid,
        expire_at: Date.now() + (Number(auth.expiresIn) || 7200) * 1000,
      });
    } catch {
      // ignore cache save failure
    }
    return res.json({
      ok: true,
      token: auth.token,
      uid: auth.uid,
      expiresIn: auth.expiresIn || 7200,
    });
  } catch (err) {
    const msg = (err && err.message) || "登录失败";
    console.error("[咕咚] 登录失败:", msg);
    return res.json({ ok: false, msg });
  }
});

router.post("/api/codoon/upload", async (req, res) => {
  try {
    const body = req.body || {};
    const token = String(body.token || "").trim();
    const uid = String(body.uid || "").trim();
    const files = Array.isArray(body.files) ? body.files : [];

    if (!token) return res.json({ ok: false, msg: "缺少咕咚 Token，请先在「账号登录」页登录" });
    if (!uid) return res.json({ ok: false, msg: "缺少 uid，请在「账号登录」页重新登录一次" });
    if (!files.length) return res.json({ ok: false, msg: "请先选择要上传的文件" });
    if (files.length > 30) return res.json({ ok: false, msg: "一次最多 30 个文件" });

    const opts = {
      token,
      uid,
      sport: Number(body.sport) || 1,
      cadence:
        body.cadence === "" || body.cadence == null ? 176 : Math.max(0, Number(body.cadence) || 0),
      start: body.start ? String(body.start) : "",
      refreshAuth: async () => {
        const cached = readAuth(CODOON_AUTH_FILE) || {};
        if (cached.refresh_token) {
          try {
            const refreshed = await refreshToken(cached.refresh_token);
            writeAuth(CODOON_AUTH_FILE, {
              ...cached,
              refresh_token: refreshed.refreshToken,
              user_id: refreshed.uid || cached.user_id,
            });
            return { token: refreshed.token, uid: refreshed.uid || cached.user_id };
          } catch {
            // fallback to password re-login
          }
        }
        if (cached.phone && cached.password) {
          const relogin = await login(cached.phone, cached.password);
          return { token: relogin.token, uid: relogin.uid };
        }
        return null;
      },
    };

    const results = [];
    let success = 0;

    for (const file of files) {
      try {
        if (!file || !file.name || !file.data) throw new Error("文件内容为空");
        if (/\.zip$/i.test(String(file.name))) {
          throw new Error("不支持 ZIP，请直接上传 .fit / .gpx / .tcx / .json");
        }
        const buf = Buffer.from(String(file.data).replace(/^data:[^,]*,/, ""), "base64");
        if (buf.length < 20) throw new Error("文件内容为空");

        const uploaded = await uploadOne(String(file.name), buf, opts);
        success++;
        results.push({
          name: String(file.name),
          ok: true,
          routeId: uploaded.routeId,
          distance: uploaded.distance,
          duration: uploaded.duration,
          pace: uploaded.pace,
          points: uploaded.points,
          startText: uploaded.startText,
        });
      } catch (err) {
        const msg = (err && err.message) || "上传失败";
        console.error(`[咕咚] 上传 ${file && file.name} 失败:`, msg);
        results.push({ name: file && file.name, ok: false, msg });
      }
    }

    return res.json({
      ok: true,
      success,
      failed: results.filter((r) => !r.ok).length,
      results,
    });
  } catch (err) {
    const msg = (err && err.message) || "上传失败";
    console.error("[咕咚] 上传异常:", msg);
    return res.json({ ok: false, msg });
  }
});

export default router;
