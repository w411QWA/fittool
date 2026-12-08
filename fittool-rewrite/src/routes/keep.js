import express from "express";
import fs from "fs";
import path from "path";
import { KEEP_TEMPLATE_DIR, desktopDir } from "../config.js";
import {
  KeepTool,
  tokenClaims,
  templateDir,
  saveTemplateFile,
  listTemplates,
  loadTemplate,
  fitToActivity,
  buildPayload,
  unzipBuffer,
} from "../integrations/keep.js";

const router = express.Router();
const KEEP_LOGIN_NAME = "13800138000";
const UPLOAD_JOBS = new Map();

function updateUploadJob(jobId, patch) {
  if (!jobId) return;
  const prev = UPLOAD_JOBS.get(jobId) || { total: 0, done: 0, name: "", updatedAt: Date.now() };
  UPLOAD_JOBS.set(jobId, { ...prev, ...patch, updatedAt: Date.now() });
  if (UPLOAD_JOBS.size > 100) {
    const now = Date.now();
    for (const [k, v] of UPLOAD_JOBS.entries()) {
      if (now - (v.updatedAt || 0) > 600000) UPLOAD_JOBS.delete(k);
    }
  }
}

router.get("/api/keep/upload_progress", (req, res) => {
  const jobId = String(req.query.jobId || "").trim();
  if (!jobId || !UPLOAD_JOBS.has(jobId)) {
    return res.json({ ok: false });
  }
  const st = UPLOAD_JOBS.get(jobId);
  return res.json({ ok: true, total: st.total, done: st.done, name: st.name || "", phase: st.phase || "" });
});

try {
  fs.mkdirSync(KEEP_TEMPLATE_DIR, { recursive: true });
} catch (err) {
  console.error("[Keep] 模板目录创建失败:", err);
}

function createKeepClient(rawToken) {
  const token = String(rawToken || "").replace(/^Bearer\s+/, "");
  let uid;
  try {
    uid = tokenClaims(token)._id;
  } catch {
    throw new Error("Keep 会话无效，请粘贴正确的 JWT Token（可在「账号登录」页获取）");
  }
  return new KeepTool(KEEP_LOGIN_NAME, {
    expectedUid: uid,
    sessionData: { provider: "keep", uid, token },
  });
}

function formatKeepError(err) {
  const msg = (err && err.message) || "Keep 请求失败";
  console.error("[Keep]", msg);
  return { ok: false, msg };
}

function saveTokenToDesktop(token, phone, uid) {
  if (process.platform !== "win32" || process.env.FIT_NO_TOKEN_SAVE === "1") {
    return null;
  }
  try {
    const dir = path.join(desktopDir(), "账号token");
    fs.mkdirSync(dir, { recursive: true });
    let name = String(phone || "").replace(/[\\/:*?"<>|]/g, "_").trim();
    if (!name) name = String(uid || "").replace(/[\\/:*?"<>|]/g, "_").trim() || "unknown";
    const filePath = path.join(dir, `${name}.txt`);
    fs.writeFileSync(filePath, String(token || ""), "utf8");
    return filePath;
  } catch (err) {
    console.error("[Keep] 保存 Token 到桌面失败:", (err && err.message) || err);
    return null;
  }
}

router.post("/api/keep/login_pwd", async (req, res) => {
  try {
    const { phone, password } = req.body || {};
    if (!phone || !password) {
      return res.json({ ok: false, msg: "请输入手机号和密码" });
    }
    const client = new KeepTool(String(phone).trim(), {});
    await client.login(String(password));
    const session = client.exportSession;
    client.close();
    const saved = saveTokenToDesktop(session.token, String(phone).trim(), session.uid);
    return res.json({ ok: true, token: session.token, uid: session.uid, saved });
  } catch (err) {
    return res.json(formatKeepError(err));
  }
});

router.post("/api/keep/send_sms", async (req, res) => {
  try {
    const { phone } = req.body || {};
    if (!phone) return res.json({ ok: false, msg: "请输入手机号" });
    const client = new KeepTool(String(phone).trim(), {});
    await client.sendSms(String(phone).trim());
    client.close();
    return res.json({ ok: true });
  } catch (err) {
    return res.json(formatKeepError(err));
  }
});

router.post("/api/keep/login_sms", async (req, res) => {
  try {
    const { phone, code } = req.body || {};
    if (!phone || !code) return res.json({ ok: false, msg: "请输入手机号和验证码" });
    const client = new KeepTool(String(phone).trim(), {});
    await client.verifySms(String(phone).trim(), String(code).trim());
    const session = client.exportSession;
    client.close();
    const saved = saveTokenToDesktop(session.token, String(phone).trim(), session.uid);
    return res.json({ ok: true, token: session.token, uid: session.uid, saved });
  } catch (err) {
    return res.json(formatKeepError(err));
  }
});

router.post("/api/keep/get_records", async (req, res) => {
  try {
    const { token } = req.body || {};
    if (!token) return res.json({ ok: false, msg: "缺少 Token" });
    const client = createKeepClient(token);
    const records = await client.fetchRecords();
    client.close();
    return res.json({ ok: true, records });
  } catch (err) {
    return res.json(formatKeepError(err));
  }
});

router.post("/api/keep/batch_convert", async (req, res) => {
  try {
    const { token, log_ids = [], shift_seconds = 30 } = req.body || {};
    if (!token) return res.json({ ok: false, msg: "缺少 Token" });
    if (!Array.isArray(log_ids) || log_ids.length === 0) {
      return res.json({ ok: false, msg: "请先选择要转换的记录" });
    }

    const client = createKeepClient(token);
    let success = 0;
    const failedIds = [];
    for (const logId of log_ids) {
      try {
        const shift = Math.max(30, Number(shift_seconds) || 30);
        const payload = await client.convertRecord(String(logId), shift);
        const uploaded = await client.uploadPayload(payload);
        if (uploaded) success++;
        else failedIds.push(logId);
      } catch (err) {
        console.error(`[Keep] 处理 ${logId} 失败:`, (err && err.message) || err);
        failedIds.push(logId);
      }
    }
    client.close();
    return res.json({ ok: true, success, failed: failedIds.length, failedIds });
  } catch (err) {
    return res.json(formatKeepError(err));
  }
});

router.post("/api/keep/delete_records", async (req, res) => {
  try {
    const { token, log_ids = [] } = req.body || {};
    if (!token) return res.json({ ok: false, msg: "缺少 Token" });
    if (!Array.isArray(log_ids) || log_ids.length === 0) {
      return res.json({ ok: false, msg: "请先选择要删除的记录" });
    }

    const client = createKeepClient(token);
    const deleted = [];
    const failed = [];
    for (const logId of log_ids) {
      try {
        const resp = await client.proto._request("PUT", `/pd/v3/runninglog/${String(logId)}/stage`, {
          authenticated: true,
        });
        if (resp && resp.ok === true) deleted.push(String(logId));
        else failed.push(String(logId));
      } catch (err) {
        console.error(`[Keep] 删除 ${logId} 失败:`, (err && err.message) || err);
        failed.push(String(logId));
      }
    }
    client.close();
    return res.json({
      ok: true,
      count: deleted.length,
      failedCount: failed.length,
      deleted,
      failed,
    });
  } catch (err) {
    return res.json(formatKeepError(err));
  }
});

router.post("/api/keep/save_template", async (req, res) => {
  try {
    const { token, log_ids = [] } = req.body || {};
    if (!token) return res.json({ ok: false, msg: "缺少 Token" });
    if (!Array.isArray(log_ids) || log_ids.length === 0) {
      return res.json({ ok: false, msg: "请先选择要保存的记录" });
    }

    const client = createKeepClient(token);
    const dir = templateDir(path.join(KEEP_TEMPLATE_DIR, String(client.uid || "unknown")));
    let count = 0;
    for (const logId of log_ids) {
      try {
        const payload = await client.convertRecord(String(logId), 0);
        saveTemplateFile(dir, String(logId), payload);
        count++;
      } catch (err) {
        console.error(`[Keep] 保存模板 ${logId} 失败:`, (err && err.message) || err);
      }
    }
    client.close();
    return res.json({ ok: true, count });
  } catch (err) {
    return res.json(formatKeepError(err));
  }
});

router.post("/api/keep/upload_template_to_client", async (req, res) => {
  try {
    const { client_token, src_token } = req.body || {};
    if (!client_token) return res.json({ ok: false, msg: "缺少客户 Token" });
    if (!src_token) {
      return res.json({
        ok: false,
        msg: "缺少源账号 Token：模板已按账号隔离，必须指定从哪个账号的模板里取",
      });
    }

    const srcClient = createKeepClient(src_token);
    const srcUid = String(srcClient.uid || "unknown");
    srcClient.close();

    const targetClient = createKeepClient(client_token);
    const dir = templateDir(path.join(KEEP_TEMPLATE_DIR, srcUid));
    const files = listTemplates(dir).filter((f) => f.endsWith(".json"));
    let count = 0;
    for (const f of files) {
      try {
        const tpl = loadTemplate(dir, f);
        if (await targetClient.uploadPayload(tpl)) count++;
      } catch (err) {
        console.error(`[Keep] 上传模板 ${f} 失败:`, (err && err.message) || err);
      }
    }
    targetClient.close();
    return res.json({ ok: true, count, total: files.length });
  } catch (err) {
    return res.json(formatKeepError(err));
  }
});

router.post("/api/keep/upload_fit", async (req, res) => {
  const { client_token, files = [], jobId = "" } = req.body || {};
  const jid = String(jobId || "").trim();
  try {
    if (!client_token) return res.json({ ok: false, msg: "缺少客户 Token" });
    if (!Array.isArray(files) || files.length === 0) {
      return res.json({ ok: false, msg: "请先选择 FIT 或 ZIP 文件" });
    }

    const parsedFiles = [];
    const results = [];
    let totalFits = 0;

    for (const f of files) {
      const name = String(f.name || "unnamed");
      try {
        const rawBuf = Buffer.from(String(f.data || ""), "base64");
        if (rawBuf.length === 0) {
          throw new Error(
            "文件内容为空（0 字节）：如果是从压缩包里直接拖出来的文件，请先解压到文件夹，或直接上传整个 ZIP"
          );
        }
        const lower = name.toLowerCase();
        const fitBufs = [];
        if (lower.endsWith(".zip")) {
          const entries = unzipBuffer(rawBuf);
          for (const e of entries) {
            if (e.name.toLowerCase().endsWith(".fit")) {
              fitBufs.push({ name: e.name, data: e.data });
            }
          }
          if (fitBufs.length === 0) throw new Error("ZIP 中未找到 .fit 文件");
        } else if (lower.endsWith(".fit")) {
          fitBufs.push({ name, data: rawBuf });
        } else {
          throw new Error("仅支持 .fit 或 .zip 文件");
        }
        totalFits += fitBufs.length;
        parsedFiles.push({ name, fitBufs });
      } catch (err) {
        console.error(`[Keep] 解析文件 ${name} 失败:`, (err && err.message) || err);
        results.push({ name, ok: false, msg: (err && err.message) || "处理失败" });
      }
    }

    updateUploadJob(jid, { total: totalFits, done: 0, name: "解析完成，开始上传", phase: "upload" });

    const client = createKeepClient(client_token);
    const uid = tokenClaims(client_token)._id;
    const uploadedEntries = [];
    let doneFits = 0;

    for (const item of parsedFiles) {
      let uploaded = 0;
      const starts = [];
      try {
        for (const fit of item.fitBufs) {
          updateUploadJob(jid, { total: totalFits, done: doneFits, name: fit.name, phase: "upload" });
          const activity = fitToActivity(fit.data);
          const payload = buildPayload(activity, uid);
          const ok = await client.uploadPayload(payload);
          doneFits++;
          updateUploadJob(jid, { total: totalFits, done: doneFits, name: fit.name, phase: "upload" });
          if (!ok) continue;
          const startNum = Number(payload.startTime);
          uploadedEntries.push({ fileName: item.name, fitName: fit.name, start: startNum, payload });
          starts.push({ fit: fit.name, start: startNum, payload });
          uploaded++;
        }
        results.push({
          name: item.name,
          ok: uploaded > 0,
          uploaded,
          fits: item.fitBufs.length,
          starts: starts.map((s) => ({ fit: s.fit, start: s.start })),
          _payloads: starts,
          skipped: [],
          msg: uploaded === 0 ? "Keep 未受理（可能限流），可稍后补传" : undefined,
        });
      } catch (err) {
        console.error(`[Keep] 上传文件 ${item.name} 失败:`, (err && err.message) || err);
        results.push({ name: item.name, ok: false, msg: (err && err.message) || "处理失败" });
      }
    }

    const fetchServerStarts = async () => {
      const recResp = await client.proto.getRecords();
      const list = [];
      const groups = (recResp && recResp.data && recResp.data.records) || [];
      for (const g of groups) {
        for (const log of (g && g.logs) || []) {
          const st = log && log.stats && log.stats.startTime;
          if (st) list.push(Number(st));
        }
      }
      return list;
    };

    let autoRetried = 0;
    let verifyUnknown = false;

    if (uploadedEntries.length > 0) {
      updateUploadJob(jid, { total: totalFits, done: totalFits, name: "等待 2 秒回查 Keep 账号记录…", phase: "verify" });
      await new Promise((r) => setTimeout(r, 2000));
      let serverStarts = null;
      try {
        serverStarts = await fetchServerStarts();
      } catch (err) {
        console.error("[Keep] 上传后回查失败:", (err && err.message) || err);
        verifyUnknown = true;
      }

      if (serverStarts) {
        const missing = [];
        for (const r of results) {
          if (!r._payloads || !r._payloads.length) continue;
          for (const s of r._payloads) {
            const found = serverStarts.some((t) => Math.abs(t - s.start) <= 5000);
            if (!found) missing.push(s);
          }
        }

        if (missing.length > 0) {
          updateUploadJob(jid, {
            total: totalFits,
            done: totalFits,
            name: `自动原样补传 ${missing.length} 条未查到的记录…`,
            phase: "retry",
          });
          for (const m of missing) {
            try {
              if (await client.uploadPayload(m.payload)) autoRetried++;
            } catch (err) {
              console.error("[Keep] 重复导入失败:", (err && err.message) || err);
            }
          }
          await new Promise((r) => setTimeout(r, 2000));
          try {
            serverStarts = await fetchServerStarts();
          } catch (err) {
            console.error("[Keep] 补传后回查失败:", (err && err.message) || err);
            verifyUnknown = true;
          }
        }

        if (!verifyUnknown && serverStarts) {
          for (const r of results) {
            if (!r.starts || !r.starts.length) continue;
            const verified = r.starts.filter((s) =>
              serverStarts.some((t) => Math.abs(t - s.start) <= 5000)
            ).length;
            r.verified = verified;
            if (verified < r.starts.length) {
              r.verifyFailed = true;
              r.msg =
                verified === 0
                  ? "重复导入后账号里仍查不到，属「未确认」：请自行到 Keep 账号核对，缺的可以再补传"
                  : `只查到 ${verified}/${r.starts.length} 条，其余属「未确认」，请核对后补传`;
            }
          }
        }
      }
    }

    for (const r of results) delete r._payloads;
    client.close();
    if (jid) setTimeout(() => UPLOAD_JOBS.delete(jid), 30000);

    const success = results.reduce(
      (acc, r) => acc + (r.ok ? (Array.isArray(r.starts) ? r.starts.length : r.uploaded || 0) : 0),
      0
    );
    const failed = results.filter((r) => !r.ok).length;
    return res.json({
      ok: true,
      received: totalFits,
      success,
      failed,
      autoRetried,
      verifyUnknown,
      results,
    });
  } catch (err) {
    if (jid) UPLOAD_JOBS.delete(jid);
    return res.json(formatKeepError(err));
  }
});

export default router;
