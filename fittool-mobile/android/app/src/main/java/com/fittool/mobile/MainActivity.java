package com.fittool.mobile;

import android.net.Uri;
import android.os.Bundle;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebView;
import android.widget.Toast;

import androidx.activity.OnBackPressedCallback;

import com.getcapacitor.BridgeActivity;
import com.getcapacitor.BridgeWebViewClient;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Comparator;
import java.util.HashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

public class MainActivity extends BridgeActivity {
    private static final String TIANDITU_KEY = "41687b357b8bc0819b20475a76adf150";
    private static final long CACHE_TTL_MS = 7L * 24 * 60 * 60 * 1000;
    private static final int MAX_TILE_BYTES = 5 * 1024 * 1024;
    private static final long MAX_CACHE_BYTES = 150L * 1024 * 1024;
    private static final ExecutorService CACHE_PRUNE_EXEC = Executors.newSingleThreadExecutor();
    private long lastBackPressMs = 0L;

    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(FitToolNativePlugin.class);
        super.onCreate(savedInstanceState);

        CACHE_PRUNE_EXEC.execute(this::pruneTileCache);

        getOnBackPressedDispatcher().addCallback(this, new OnBackPressedCallback(true) {
            @Override
            public void handleOnBackPressed() {
                WebView wv = bridge != null ? bridge.getWebView() : null;
                if (wv == null) {
                    finish();
                    return;
                }
                wv.evaluateJavascript(
                    "(typeof window.__ftHandleBack==='function' && window.__ftHandleBack()) ? '1' : '0'",
                    val -> {
                        if (val != null && val.contains("1")) {
                            return;
                        }
                        String curUrl = wv.getUrl();
                        boolean onSubPage = curUrl != null && (curUrl.contains("/m.html") || curUrl.contains("/codoon-upload.html"));
                        if (onSubPage) {
                            if (wv.canGoBack()) {
                                wv.goBack();
                            } else {
                                wv.loadUrl("https://localhost/index.html");
                            }
                            return;
                        }
                        long now = System.currentTimeMillis();
                        if (now - lastBackPressMs < 2000L) {
                            finish();
                        } else {
                            lastBackPressMs = now;
                            Toast.makeText(MainActivity.this, "再按一次返回退出 迹步", Toast.LENGTH_SHORT).show();
                        }
                    }
                );
            }
        });

        if (this.bridge != null && this.bridge.getWebView() != null) {
            this.bridge.setWebViewClient(new BridgeWebViewClient(this.bridge) {
                @Override
                public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                    Uri uri = request.getUrl();
                    if (uri != null && "localhost".equalsIgnoreCase(uri.getHost())) {
                        String path = uri.getPath();
                        if ("/api/tile-proxy".equals(path)) {
                            return handleTiandituTile(uri);
                        }
                        if ("/api/tile".equals(path)) {
                            return handleExternalTile(uri);
                        }
                    }
                    return super.shouldInterceptRequest(view, request);
                }
            });
        }
    }

    private WebResourceResponse handleTiandituTile(Uri uri) {
        int x, y, z;
        try {
            x = Integer.parseInt(uri.getQueryParameter("x"));
            y = Integer.parseInt(uri.getQueryParameter("y"));
            z = Integer.parseInt(uri.getQueryParameter("z"));
        } catch (Exception e) {
            return errorResponse(400);
        }
        if (x < 0 || y < 0 || z < 0 || z > 22) return errorResponse(400);

        String layer = uri.getQueryParameter("layer");
        if (!"img".equals(layer) && !"cia".equals(layer) && !"vec".equals(layer) && !"cva".equals(layer)) {
            layer = "img";
        }

        String cacheKey = "tdt:" + layer + ":" + z + ":" + x + ":" + y;
        byte[] cached = readTileCache(cacheKey);
        if (cached != null) return imageResponse(cached);

        int sub = (int) (((long) x + (long) y) % 7L);
        String target = "http://t" + sub + ".tianditu.gov.cn/" + layer + "_w/wmts"
            + "?SERVICE=WMTS&REQUEST=GetTile&VERSION=1.0.0&LAYER=" + layer + "&STYLE=default"
            + "&TILEMATRIXSET=w&FORMAT=tiles&TILEMATRIX=" + z + "&TILEROW=" + y + "&TILECOL=" + x
            + "&tk=" + TIANDITU_KEY;

        Map<String, String> headers = new HashMap<>();
        headers.put("User-Agent", "PaceLab-TileCache/2.0");
        headers.put("Accept", "image/avif,image/webp,image/apng,image/*,*/*;q=0.8");

        byte[] data = fetchTileWithRetry(target, headers);
        if (isValidImage(data)) {
            writeTileCache(cacheKey, data);
            return imageResponse(data);
        }
        return errorResponse(502);
    }

    private WebResourceResponse handleExternalTile(Uri uri) {
        String target = uri.getQueryParameter("u");
        if (target == null) return errorResponse(400);
        Uri parsed;
        try {
            parsed = Uri.parse(target);
        } catch (Exception e) {
            return errorResponse(400);
        }
        String scheme = parsed.getScheme() != null ? parsed.getScheme().toLowerCase(Locale.ROOT) : "";
        String host = parsed.getHost() != null ? parsed.getHost() : "";
        if ((!"http".equals(scheme) && !"https".equals(scheme)) || isPrivateHost(host)) {
            return errorResponse(403);
        }

        String cacheKey = "url:" + target;
        byte[] cached = readTileCache(cacheKey);
        if (cached != null) return imageResponse(cached);

        Map<String, String> headers = new HashMap<>();
        String lower = host.toLowerCase(Locale.ROOT);
        if (lower.contains("tianditu")) {
            headers.put("User-Agent", "PaceLab-TileCache/2.0");
        } else {
            headers.put("User-Agent", "Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/126.0.0.0 Mobile Safari/537.36");
            if (lower.contains("autonavi") || lower.contains("amap")) {
                headers.put("Referer", "https://www.amap.com/");
            }
        }
        headers.put("Accept", "image/avif,image/webp,image/apng,image/*,*/*;q=0.8");

        byte[] data = fetchTileWithRetry(target, headers);
        if (isValidImage(data)) {
            writeTileCache(cacheKey, data);
            return imageResponse(data);
        }
        return errorResponse(502);
    }

    private static boolean isPrivateHost(String host) {
        String h = host.replace("[", "").replace("]", "").toLowerCase(Locale.ROOT);
        if (h.isEmpty() || "localhost".equals(h) || "0.0.0.0".equals(h) || "::1".equals(h) || h.endsWith(".local")) {
            return true;
        }
        if (h.startsWith("127.") || h.startsWith("10.") || h.startsWith("169.254.") || h.startsWith("192.168.")) {
            return true;
        }
        if (h.startsWith("172.")) {
            String[] p = h.split("\\.");
            if (p.length == 4) {
                try {
                    int oct2 = Integer.parseInt(p[1]);
                    if (oct2 >= 16 && oct2 <= 31) return true;
                } catch (Exception ignored) {}
            }
        }
        if (h.startsWith("100.")) {
            String[] p = h.split("\\.");
            if (p.length == 4) {
                try {
                    int oct2 = Integer.parseInt(p[1]);
                    if (oct2 >= 64 && oct2 <= 127) return true;
                } catch (Exception ignored) {}
            }
        }
        return h.startsWith("fc") || h.startsWith("fd") || h.startsWith("fe80");
    }

    private static boolean isValidImage(byte[] buf) {
        if (buf == null || buf.length < 16) return false;
        boolean isPng = (buf[0] & 0xff) == 0x89 && (buf[1] & 0xff) == 0x50;
        boolean isJpg = (buf[0] & 0xff) == 0xff && (buf[1] & 0xff) == 0xd8;
        boolean isWebp = buf.length > 11 && buf[8] == 0x57 && buf[9] == 0x45;
        boolean isGif = buf[0] == 0x47 && buf[1] == 0x49;
        return isPng || isJpg || isWebp || isGif;
    }

    private byte[] fetchTileWithRetry(String urlStr, Map<String, String> headers) {
        for (int attempt = 0; attempt < 2; attempt++) {
            HttpURLConnection conn = null;
            try {
                conn = (HttpURLConnection) new URL(urlStr).openConnection();
                conn.setConnectTimeout(9000);
                conn.setReadTimeout(9000);
                conn.setInstanceFollowRedirects(false);
                for (Map.Entry<String, String> e : headers.entrySet()) {
                    conn.setRequestProperty(e.getKey(), e.getValue());
                }
                int code = conn.getResponseCode();
                if (code >= 200 && code < 300) {
                    long contentLen = conn.getContentLengthLong();
                    if (contentLen > MAX_TILE_BYTES) return null;
                    try (InputStream is = conn.getInputStream(); ByteArrayOutputStream bos = new ByteArrayOutputStream()) {
                        byte[] buf = new byte[4096];
                        int total = 0;
                        int n;
                        while ((n = is.read(buf)) != -1) {
                            total += n;
                            if (total > MAX_TILE_BYTES) return null;
                            bos.write(buf, 0, n);
                        }
                        return bos.toByteArray();
                    }
                }
            } catch (Exception ignored) {
            } finally {
                if (conn != null) conn.disconnect();
            }
        }
        return null;
    }

    private File tileCacheFile(String key) {
        try {
            MessageDigest md = MessageDigest.getInstance("SHA-1");
            byte[] dig = md.digest(key.getBytes("UTF-8"));
            StringBuilder sb = new StringBuilder();
            for (byte b : dig) sb.append(String.format(Locale.ROOT, "%02x", b));
            String hash = sb.toString();
            File dir = new File(new File(getCacheDir(), "tile-cache"), hash.substring(0, 2));
            return new File(dir, hash + ".bin");
        } catch (Exception e) {
            return null;
        }
    }

    private byte[] readTileCache(String key) {
        try {
            File f = tileCacheFile(key);
            if (f == null || !f.exists()) return null;
            if (System.currentTimeMillis() - f.lastModified() > CACHE_TTL_MS) return null;
            try (FileInputStream fis = new FileInputStream(f); ByteArrayOutputStream bos = new ByteArrayOutputStream()) {
                byte[] buf = new byte[4096];
                int n;
                while ((n = fis.read(buf)) != -1) bos.write(buf, 0, n);
                return bos.toByteArray();
            }
        } catch (Exception ignored) {
            return null;
        }
    }

    private void writeTileCache(String key, byte[] data) {
        try {
            File f = tileCacheFile(key);
            if (f == null) return;
            File parent = f.getParentFile();
            if (parent != null && !parent.exists()) parent.mkdirs();
            File tmp = new File(parent, f.getName() + "." + Thread.currentThread().getId() + ".tmp");
            try (FileOutputStream fos = new FileOutputStream(tmp)) {
                fos.write(data);
            }
            if (!tmp.renameTo(f)) {
                f.delete();
                if (!tmp.renameTo(f)) {
                    tmp.delete();
                }
            }
        } catch (Exception ignored) {}
    }

    private void pruneTileCache() {
        try {
            File root = new File(getCacheDir(), "tile-cache");
            File[] subs = root.listFiles();
            if (subs == null) return;
            long now = System.currentTimeMillis();
            long total = 0L;
            List<File> kept = new ArrayList<>();
            for (File sub : subs) {
                File[] files = sub.listFiles();
                if (files == null) continue;
                for (File f : files) {
                    if (!f.isFile()) continue;
                    if (now - f.lastModified() > CACHE_TTL_MS || f.getName().endsWith(".tmp")) {
                        f.delete();
                        continue;
                    }
                    total += f.length();
                    kept.add(f);
                }
            }
            if (total > MAX_CACHE_BYTES) {
                Collections.sort(kept, Comparator.comparingLong(File::lastModified));
                long target = (MAX_CACHE_BYTES * 8L) / 10L;
                for (File f : kept) {
                    if (total <= target) break;
                    long len = f.length();
                    if (f.delete()) total -= len;
                }
            }
        } catch (Exception ignored) {}
    }

    private static String detectImageMime(byte[] buf) {
        if (buf.length > 3 && (buf[0] & 0xff) == 0x89 && (buf[1] & 0xff) == 0x50) return "image/png";
        if (buf.length > 2 && (buf[0] & 0xff) == 0xff && (buf[1] & 0xff) == 0xd8) return "image/jpeg";
        if (buf.length > 11 && buf[8] == 0x57 && buf[9] == 0x45) return "image/webp";
        if (buf.length > 5 && buf[0] == 0x47 && buf[1] == 0x49) return "image/gif";
        return "image/jpeg";
    }

    private static WebResourceResponse imageResponse(byte[] data) {
        Map<String, String> headers = new HashMap<>();
        headers.put("Access-Control-Allow-Origin", "*");
        headers.put("Cache-Control", "public, max-age=604800");
        return new WebResourceResponse(detectImageMime(data), null, 200, "OK", headers, new ByteArrayInputStream(data));
    }

    private static WebResourceResponse errorResponse(int code) {
        Map<String, String> headers = new HashMap<>();
        headers.put("Access-Control-Allow-Origin", "*");
        return new WebResourceResponse("text/plain", "UTF-8", code, "Error", headers, new ByteArrayInputStream(new byte[0]));
    }
}
