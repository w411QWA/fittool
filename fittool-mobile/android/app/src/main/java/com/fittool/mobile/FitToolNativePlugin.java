package com.fittool.mobile;

import android.Manifest;
import android.annotation.SuppressLint;
import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.Context;
import android.content.Intent;
import android.location.Location;
import android.location.LocationListener;
import android.location.LocationManager;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Environment;
import android.os.Handler;
import android.os.Looper;
import android.provider.MediaStore;
import android.util.Base64;

import androidx.annotation.NonNull;
import androidx.core.content.FileProvider;

import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.ArrayList;
import java.util.Iterator;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicBoolean;

@CapacitorPlugin(
    name = "FitToolNative",
    permissions = {
        @Permission(
            strings = {
                Manifest.permission.ACCESS_FINE_LOCATION,
                Manifest.permission.ACCESS_COARSE_LOCATION
            },
            alias = "location"
        )
    }
)
public class FitToolNativePlugin extends Plugin {
    private static final ExecutorService HTTP_POOL = Executors.newCachedThreadPool();

    @PluginMethod
    public void httpRequest(PluginCall call) {
        final String urlStr = call.getString("url", "");
        final String method = call.getString("method", "GET").toUpperCase();
        final JSObject reqHeaders = call.getObject("headers", new JSObject());
        final String bodyBase64 = call.getString("bodyBase64", "");
        final int timeoutMs = call.getInt("timeoutMs", 25000);

        if (urlStr == null || urlStr.isEmpty()) {
            call.reject("Missing URL");
            return;
        }

        HTTP_POOL.execute(() -> {
            HttpURLConnection conn = null;
            try {
                URL url = new URL(urlStr);
                conn = (HttpURLConnection) url.openConnection();
                conn.setRequestMethod(method);
                conn.setConnectTimeout(timeoutMs);
                conn.setReadTimeout(timeoutMs);
                conn.setInstanceFollowRedirects(false);
                conn.setUseCaches(false);

                if (reqHeaders != null) {
                    Iterator<String> keys = reqHeaders.keys();
                    while (keys.hasNext()) {
                        String key = keys.next();
                        String val = reqHeaders.getString(key);
                        if (val != null) {
                            conn.setRequestProperty(key, val);
                        }
                    }
                }

                if (bodyBase64 != null && !bodyBase64.isEmpty()) {
                    byte[] bodyBytes = Base64.decode(bodyBase64, Base64.DEFAULT);
                    conn.setDoOutput(true);
                    conn.setFixedLengthStreamingMode(bodyBytes.length);
                    try (OutputStream os = conn.getOutputStream()) {
                        os.write(bodyBytes);
                        os.flush();
                    }
                }

                int status = conn.getResponseCode();
                String statusText = conn.getResponseMessage();
                InputStream stream = status >= 400 ? conn.getErrorStream() : conn.getInputStream();
                byte[] respBytes = readAllBytes(stream);

                JSObject respHeaders = new JSObject();
                Map<String, List<String>> hdrMap = conn.getHeaderFields();
                if (hdrMap != null) {
                    for (Map.Entry<String, List<String>> entry : hdrMap.entrySet()) {
                        if (entry.getKey() != null && entry.getValue() != null && !entry.getValue().isEmpty()) {
                            respHeaders.put(entry.getKey().toLowerCase(), entry.getValue().get(0));
                        }
                    }
                }

                JSObject result = new JSObject();
                result.put("status", status);
                result.put("statusText", statusText != null ? statusText : "");
                result.put("headers", respHeaders);
                result.put("bodyBase64", Base64.encodeToString(respBytes, Base64.NO_WRAP));
                result.put("url", conn.getURL() != null ? conn.getURL().toString() : urlStr);
                call.resolve(result);
            } catch (Exception e) {
                call.reject("Network error: " + e.getMessage(), e);
            } finally {
                if (conn != null) {
                    conn.disconnect();
                }
            }
        });
    }

    @PluginMethod
    public void getLocation(PluginCall call) {
        if (getPermissionState("location") != PermissionState.GRANTED) {
            requestPermissionForAlias("location", call, "locationPermsCallback");
            return;
        }
        fetchAndroidLocation(call);
    }

    @PermissionCallback
    private void locationPermsCallback(PluginCall call) {
        if (getPermissionState("location") == PermissionState.GRANTED) {
            fetchAndroidLocation(call);
        } else {
            call.reject("未授予手机位置权限，请在系统设置中允许 FitTool 访问位置信息", "PERMISSION_DENIED");
        }
    }

    @SuppressLint("MissingPermission")
    private void fetchAndroidLocation(PluginCall call) {
        final int timeoutMs = Math.max(4000, Math.min(25000, call.getInt("timeoutMs", 12000)));
        final Context ctx = getContext();
        final LocationManager lm = (LocationManager) ctx.getSystemService(Context.LOCATION_SERVICE);
        if (lm == null) {
            call.reject("系统定位服务不可用");
            return;
        }

        Handler mainHandler = new Handler(Looper.getMainLooper());
        mainHandler.post(() -> {
            List<String> providers = new ArrayList<>();
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                try {
                    if (lm.isProviderEnabled(LocationManager.FUSED_PROVIDER)) {
                        providers.add(LocationManager.FUSED_PROVIDER);
                    }
                } catch (Exception ignored) {}
            }
            try {
                if (lm.isProviderEnabled(LocationManager.GPS_PROVIDER)) {
                    providers.add(LocationManager.GPS_PROVIDER);
                }
            } catch (Exception ignored) {}
            try {
                if (lm.isProviderEnabled(LocationManager.NETWORK_PROVIDER)) {
                    providers.add(LocationManager.NETWORK_PROVIDER);
                }
            } catch (Exception ignored) {}

            // Check fresh last-known fix first
            Location bestLast = null;
            long now = System.currentTimeMillis();
            for (String p : providers) {
                try {
                    Location l = lm.getLastKnownLocation(p);
                    if (l != null && (bestLast == null || l.getAccuracy() < bestLast.getAccuracy())) {
                        bestLast = l;
                    }
                } catch (Exception ignored) {}
            }

            if (bestLast != null && (now - bestLast.getTime()) <= 25000 && bestLast.getAccuracy() <= 25f) {
                call.resolve(locationToJs(bestLast));
                return;
            }

            if (providers.isEmpty()) {
                if (bestLast != null) {
                    call.resolve(locationToJs(bestLast));
                } else {
                    call.reject("手机定位开关未打开，请下拉状态栏开启「位置信息 / GPS」");
                }
                return;
            }

            final AtomicBoolean finished = new AtomicBoolean(false);
            final Location[] bestLive = new Location[] { bestLast };
            final List<LocationListener> activeListeners = new ArrayList<>();

            final Runnable cleanup = () -> {
                for (LocationListener listener : activeListeners) {
                    try {
                        lm.removeUpdates(listener);
                    } catch (Exception ignored) {}
                }
                activeListeners.clear();
            };

            final Runnable timeoutTask = () -> {
                if (finished.compareAndSet(false, true)) {
                    cleanup.run();
                    if (bestLive[0] != null) {
                        call.resolve(locationToJs(bestLive[0]));
                    } else {
                        call.reject("GPS 搜星超时，请移至窗边/室外并确认已开启定位服务");
                    }
                }
            };

            for (String provider : providers) {
                LocationListener listener = new LocationListener() {
                    @Override
                    public void onLocationChanged(@NonNull Location location) {
                        if (finished.get()) return;
                        if (bestLive[0] == null || location.getAccuracy() <= bestLive[0].getAccuracy()) {
                            bestLive[0] = location;
                        }
                        boolean isGps = LocationManager.GPS_PROVIDER.equals(location.getProvider());
                        if (location.getAccuracy() <= 25f || (isGps && location.getAccuracy() <= 50f)) {
                            if (finished.compareAndSet(false, true)) {
                                mainHandler.removeCallbacks(timeoutTask);
                                cleanup.run();
                                call.resolve(locationToJs(location));
                            }
                        }
                    }

                    @Override
                    public void onStatusChanged(String p, int status, Bundle extras) {}
                    @Override
                    public void onProviderEnabled(@NonNull String p) {}
                    @Override
                    public void onProviderDisabled(@NonNull String p) {}
                };

                try {
                    lm.requestLocationUpdates(provider, 300L, 0f, listener, Looper.getMainLooper());
                    activeListeners.add(listener);
                } catch (Exception ignored) {}
            }

            if (activeListeners.isEmpty()) {
                if (bestLast != null) {
                    call.resolve(locationToJs(bestLast));
                } else {
                    call.reject("无法注册系统定位监听");
                }
                return;
            }

            mainHandler.postDelayed(timeoutTask, timeoutMs);
        });
    }

    private JSObject locationToJs(Location loc) {
        JSObject obj = new JSObject();
        obj.put("latitude", loc.getLatitude());
        obj.put("longitude", loc.getLongitude());
        obj.put("accuracy", loc.hasAccuracy() ? loc.getAccuracy() : 15.0);
        if (loc.hasAltitude()) {
            obj.put("altitude", loc.getAltitude());
        }
        obj.put("provider", loc.getProvider() != null ? loc.getProvider() : "unknown");
        obj.put("timestamp", loc.getTime() > 0 ? loc.getTime() : System.currentTimeMillis());
        return obj;
    }

    @PluginMethod
    public void saveDownload(PluginCall call) {
        String rawName = call.getString("fileName", "run.fit");
        String base64 = call.getString("base64", "");
        String mimeType = call.getString("mimeType", "application/octet-stream");

        if (base64 == null || base64.isEmpty()) {
            call.reject("文件内容为空");
            return;
        }

        final String safeName = rawName.replaceAll("[\\\\/:*?\"<>|]", "_").trim();
        final String finalName = safeName.isEmpty() ? "run.fit" : safeName;

        HTTP_POOL.execute(() -> {
            try {
                byte[] data = Base64.decode(base64, Base64.DEFAULT);
                Context ctx = getContext();

                // 1. Always write a shareable copy in app cache for FileProvider sharing
                File shareDir = new File(ctx.getCacheDir(), "shared");
                if (!shareDir.exists()) shareDir.mkdirs();
                File shareFile = new File(shareDir, finalName);
                try (FileOutputStream fos = new FileOutputStream(shareFile)) {
                    fos.write(data);
                    fos.flush();
                }
                Uri shareUri = FileProvider.getUriForFile(
                    ctx,
                    ctx.getPackageName() + ".fileprovider",
                    shareFile
                );

                // 2. Save to public Download/FitTool/
                String displayPath;
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    ContentResolver resolver = ctx.getContentResolver();
                    ContentValues values = new ContentValues();
                    values.put(MediaStore.Downloads.DISPLAY_NAME, finalName);
                    values.put(MediaStore.Downloads.MIME_TYPE, mimeType);
                    values.put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS + "/FitTool");
                    Uri mediaUri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values);
                    if (mediaUri != null) {
                        try (OutputStream os = resolver.openOutputStream(mediaUri)) {
                            if (os != null) {
                                os.write(data);
                                os.flush();
                            }
                        }
                        displayPath = "Download/FitTool/" + finalName;
                    } else {
                        displayPath = shareFile.getAbsolutePath();
                    }
                } else {
                    File pubDir = new File(
                        Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS),
                        "FitTool"
                    );
                    File targetDir = pubDir;
                    if (!targetDir.exists() && !targetDir.mkdirs()) {
                        File extDir = ctx.getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS);
                        targetDir = new File(extDir != null ? extDir : ctx.getFilesDir(), "FitTool");
                        targetDir.mkdirs();
                    }
                    File outFile = new File(targetDir, finalName);
                    try (FileOutputStream fos = new FileOutputStream(outFile)) {
                        fos.write(data);
                        fos.flush();
                    }
                    displayPath = outFile.getAbsolutePath();
                }

                JSObject res = new JSObject();
                res.put("ok", true);
                res.put("fileName", finalName);
                res.put("displayPath", displayPath);
                res.put("uri", shareUri.toString());
                call.resolve(res);
            } catch (Exception e) {
                call.reject("保存文件失败: " + e.getMessage(), e);
            }
        });
    }

    @PluginMethod
    public void shareFile(PluginCall call) {
        String uriStr = call.getString("uri", "");
        String fileName = call.getString("fileName", "run.fit");
        if (uriStr == null || uriStr.isEmpty()) {
            call.reject("缺少文件 URI");
            return;
        }
        try {
            Uri uri = Uri.parse(uriStr);
            Intent intent = new Intent(Intent.ACTION_SEND);
            intent.setType("*/*");
            intent.putExtra(Intent.EXTRA_STREAM, uri);
            intent.putExtra(Intent.EXTRA_SUBJECT, fileName);
            intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
            Intent chooser = Intent.createChooser(intent, "分享 " + fileName);
            chooser.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            getContext().startActivity(chooser);
            call.resolve(new JSObject().put("ok", true));
        } catch (Exception e) {
            call.reject("分享失败: " + e.getMessage(), e);
        }
    }

    private static byte[] readAllBytes(InputStream is) throws Exception {
        if (is == null) return new byte[0];
        try (InputStream in = is; ByteArrayOutputStream bos = new ByteArrayOutputStream()) {
            byte[] buf = new byte[8192];
            int n;
            while ((n = in.read(buf)) != -1) {
                bos.write(buf, 0, n);
            }
            return bos.toByteArray();
        }
    }
}
