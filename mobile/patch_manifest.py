import json, os

cfg = json.load(open("capacitor.config.json"))
PKG = cfg["appId"]
base = "android/app/src/main/java/" + PKG.replace(".", "/")
os.makedirs(base, exist_ok=True)

# ---- AndroidManifest.xml ----
p = "android/app/src/main/AndroidManifest.xml"
s = open(p, encoding="utf-8").read()
perms = ["RECORD_AUDIO", "MODIFY_AUDIO_SETTINGS", "INTERNET", "CAMERA", "FOREGROUND_SERVICE",
         "FOREGROUND_SERVICE_MICROPHONE", "FOREGROUND_SERVICE_MEDIA_PLAYBACK", "POST_NOTIFICATIONS", "WAKE_LOCK",
         "SYSTEM_ALERT_WINDOW", "READ_MEDIA_IMAGES", "READ_MEDIA_VIDEO", "READ_MEDIA_AUDIO", "READ_MEDIA_VISUAL_USER_SELECTED", "REQUEST_INSTALL_PACKAGES"]
add = "".join('<uses-permission android:name="android.permission.%s" />\n    ' % x
              for x in perms if ("android.permission." + x) not in s)
if "READ_EXTERNAL_STORAGE" not in s:
    add += '<uses-permission android:name="android.permission.READ_EXTERNAL_STORAGE" android:maxSdkVersion="32" />\n    '
s = s.replace("<application", add + "<application", 1)
if "supportsPictureInPicture" not in s:
    s = s.replace("<activity", '<activity android:supportsPictureInPicture="true"', 1)
if "android:scheme=\"klap\"" not in s:
    s = s.replace("</activity>",
        '<intent-filter><action android:name="android.intent.action.VIEW" /><category android:name="android.intent.category.DEFAULT" />'
        '<category android:name="android.intent.category.BROWSABLE" /><data android:scheme="klap" android:host="invite" /><data android:scheme="klap" android:host="msg" /></intent-filter>\n        </activity>', 1)
if "KlapService" not in s:
    s = s.replace("</application>",
        '<service android:name=".KlapService" android:exported="false" '
        'android:foregroundServiceType="microphone|mediaPlayback" />\n    </application>', 1)
if "KlapFileProvider" not in s:
    s = s.replace("</application>",
        '<provider android:name=".KlapFileProvider" android:authorities="${applicationId}.klapfp" android:exported="false" android:grantUriPermissions="true">'
        '<meta-data android:name="android.support.FILE_PROVIDER_PATHS" android:resource="@xml/klap_paths" /></provider>\n    </application>', 1)
open(p, "w", encoding="utf-8").write(s)
os.makedirs("android/app/src/main/res/xml", exist_ok=True)
open("android/app/src/main/res/xml/klap_paths.xml", "w", encoding="utf-8").write(
    '<?xml version="1.0" encoding="utf-8"?>\n<paths>\n    <external-files-path name="updates" path="updates/" />\n</paths>\n')

# ---- assinatura fixa + versão do APK (sem isso o Android recusa atualizar por cima) ----
import re
gp = "android/app/build.gradle"
g = open(gp, encoding="utf-8").read()
if "klap.keystore" not in g:
    g = g.replace("android {", 'android {\n    signingConfigs {\n        debug {\n            storeFile file("../../klap.keystore")\n'
                  '            storePassword "klapklap"\n            keyAlias "klap"\n            keyPassword "klapklap"\n        }\n    }', 1)
KV = os.environ.get("KLAP_V", "")
mm = re.match(r"^(\d+)\.(\d+)\.(\d+)", KV)
if mm:
    code = int(mm.group(1)) * 10000000 + int(mm.group(2)) * 100000 + min(int(mm.group(3)), 99999)
    g = re.sub(r"versionCode\s+\d+", "versionCode %d" % code, g, 1)
    g = re.sub(r'versionName\s+"[^"]*"', 'versionName "%s"' % KV, g, 1)
    print("versao do APK:", KV, code)
open(gp, "w", encoding="utf-8").write(g)

# ---- Java ----
SERVICE = '''package __PKG__;

import android.Manifest;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.content.pm.ServiceInfo;
import android.graphics.Bitmap;
import android.graphics.Outline;
import android.graphics.PixelFormat;
import android.graphics.drawable.GradientDrawable;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.provider.Settings;
import android.view.Gravity;
import android.view.MotionEvent;
import android.view.View;
import android.view.ViewOutlineProvider;
import android.view.WindowManager;
import android.widget.FrameLayout;
import android.widget.ImageView;
import androidx.core.app.NotificationCompat;
import androidx.core.content.ContextCompat;

public class KlapService extends Service {
    static final String CH = "klap_call";
    static volatile KlapService inst = null;
    static volatile boolean wantBubble = false;
    static volatile Bitmap lastBmp = null;
    static volatile boolean lastSpk = false;

    private final Handler ui = new Handler(Looper.getMainLooper());
    private WindowManager wm;
    private FrameLayout bubble;
    private ImageView iv;
    private GradientDrawable ring;
    private WindowManager.LayoutParams blp;

    @Override
    public IBinder onBind(Intent intent) { return null; }

    @Override
    public void onCreate() {
        super.onCreate();
        inst = this;
    }

    @Override
    public void onDestroy() {
        inst = null;
        try { removeBubbleNow(); } catch (Exception e) { }
        super.onDestroy();
    }

    @Override
    public void onTaskRemoved(Intent rootIntent) {
        KlapPlugin.callActive = false;
        try { removeBubbleNow(); } catch (Exception e) { }
        stopSelf();
        super.onTaskRemoved(rootIntent);
    }

    public static boolean overlayOk(Context c) {
        return Build.VERSION.SDK_INT < 23 || Settings.canDrawOverlays(c);
    }

    public static void bubbleShow(boolean on) {
        wantBubble = on;
        final KlapService s = inst;
        if (s == null) return;
        s.ui.post(new Runnable() {
            public void run() {
                try { if (wantBubble) s.addBubbleNow(); else s.removeBubbleNow(); } catch (Exception e) { }
            }
        });
    }

    public static void bubbleSet(Bitmap b, boolean spk) {
        lastBmp = b; lastSpk = spk;
        final KlapService s = inst;
        if (s == null) return;
        s.ui.post(new Runnable() {
            public void run() {
                try {
                    if (wantBubble && s.bubble == null) s.addBubbleNow(); else s.paintNow();
                } catch (Exception e) { }
            }
        });
    }

    public static void bubbleClear() {
        lastBmp = null;
        bubbleShow(false);
    }

    private int dp(int v) { return (int) (v * getResources().getDisplayMetrics().density + 0.5f); }

    private void paintNow() {
        if (iv == null) return;
        if (lastBmp != null) iv.setImageBitmap(lastBmp);
        if (ring != null) ring.setStroke(dp(3), lastSpk ? 0xFF3DDC97 : 0xFF2A3350);
    }

    private void addBubbleNow() {
        if (bubble != null || lastBmp == null || !overlayOk(this)) return;
        wm = (WindowManager) getSystemService(WINDOW_SERVICE);
        int d = dp(60), pad = dp(3);
        bubble = new FrameLayout(this);
        iv = new ImageView(this);
        iv.setScaleType(ImageView.ScaleType.CENTER_CROP);
        iv.setClipToOutline(true);
        iv.setOutlineProvider(new ViewOutlineProvider() {
            @Override
            public void getOutline(View v, Outline o) { o.setOval(0, 0, v.getWidth(), v.getHeight()); }
        });
        FrameLayout.LayoutParams ip = new FrameLayout.LayoutParams(d - pad * 2, d - pad * 2);
        ip.setMargins(pad, pad, pad, pad);
        bubble.addView(iv, ip);
        ring = new GradientDrawable();
        ring.setShape(GradientDrawable.OVAL);
        ring.setColor(0xFF111827);
        ring.setStroke(dp(3), 0xFF2A3350);
        bubble.setBackground(ring);
        int type = Build.VERSION.SDK_INT >= 26 ? WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY : WindowManager.LayoutParams.TYPE_PHONE;
        blp = new WindowManager.LayoutParams(d, d, type,
                WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE | WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL, PixelFormat.TRANSLUCENT);
        blp.gravity = Gravity.TOP | Gravity.START;
        blp.x = dp(12);
        blp.y = dp(140);
        bubble.setOnTouchListener(new View.OnTouchListener() {
            int sx, sy;
            float tx, ty;
            boolean moved;
            @Override
            public boolean onTouch(View v, MotionEvent e) {
                int a = e.getActionMasked();
                if (a == MotionEvent.ACTION_DOWN) {
                    sx = blp.x; sy = blp.y; tx = e.getRawX(); ty = e.getRawY(); moved = false;
                    return true;
                }
                if (a == MotionEvent.ACTION_MOVE) {
                    float dx = e.getRawX() - tx, dy = e.getRawY() - ty;
                    if (Math.abs(dx) > dp(6) || Math.abs(dy) > dp(6)) moved = true;
                    if (moved) {
                        blp.x = sx + (int) dx; blp.y = sy + (int) dy;
                        try { wm.updateViewLayout(bubble, blp); } catch (Exception x) { }
                    }
                    return true;
                }
                if (a == MotionEvent.ACTION_UP) {
                    if (!moved) openApp();
                    return true;
                }
                return false;
            }
        });
        try {
            wm.addView(bubble, blp);
            paintNow();
        } catch (Exception e) {
            bubble = null;
        }
    }

    private void removeBubbleNow() {
        if (bubble != null && wm != null) {
            try { wm.removeView(bubble); } catch (Exception e) { }
        }
        bubble = null; iv = null; ring = null;
    }

    private void openApp() {
        try {
            Intent i = new Intent(this, MainActivity.class);
            i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_REORDER_TO_FRONT | Intent.FLAG_ACTIVITY_SINGLE_TOP);
            startActivity(i);
        } catch (Exception e) { }
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        String text = intent != null ? intent.getStringExtra("text") : null;
        if (text == null) text = "Chamada em andamento";
        if (Build.VERSION.SDK_INT >= 26) {
            NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
            nm.createNotificationChannel(new NotificationChannel(CH, "Chamada", NotificationManager.IMPORTANCE_LOW));
        }
        Intent open = new Intent(this, MainActivity.class);
        open.setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        PendingIntent pi = PendingIntent.getActivity(this, 0, open, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
        Notification n = new NotificationCompat.Builder(this, CH)
                .setContentTitle("Klap")
                .setContentText(text + " (toque para voltar)")
                .setSmallIcon(android.R.drawable.ic_btn_speak_now)
                .setContentIntent(pi)
                .setOngoing(true)
                .build();
        boolean mic = ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED;
        try {
            if (Build.VERSION.SDK_INT >= 30 && mic) {
                startForeground(1, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE);
            } else if (Build.VERSION.SDK_INT >= 29) {
                startForeground(1, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK);
            } else {
                startForeground(1, n);
            }
        } catch (Exception e) {
            stopSelf();
        }
        return START_NOT_STICKY;
    }
}
'''
PLUGIN = '''package __PKG__;

import android.app.DownloadManager;
import android.content.ContentResolver;
import android.content.ContentUris;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.database.Cursor;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.provider.MediaStore;
import android.provider.Settings;
import android.util.Base64;
import android.util.Size;
import androidx.core.app.ActivityCompat;
import androidx.core.content.ContextCompat;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import androidx.core.content.FileProvider;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.net.URLEncoder;

@CapacitorPlugin(name = "Klap")
public class KlapPlugin extends Plugin {
    public static volatile boolean callActive = false;
    public static volatile int pipW = 3, pipH = 4;
    public static volatile String pendingLink = null;
    static volatile PluginCall pendingList = null;
    static volatile KlapPlugin self = null;

    @Override
    public void load() { self = this; }

    @PluginMethod
    public void setPip(PluginCall call) {
        int w = call.getInt("w", 3), h = call.getInt("h", 4);
        double r = (double) w / Math.max(1, h);
        if (w < 1 || h < 1 || r > 2.39 || r < 0.42) { w = 3; h = 4; }
        pipW = w; pipH = h;
        call.resolve();
    }

    @PluginMethod
    public void getLink(PluginCall call) {
        JSObject o = new JSObject();
        if (pendingLink != null) o.put("url", pendingLink);
        pendingLink = null;
        call.resolve(o);
    }

    @PluginMethod
    public void startCall(PluginCall call) {
        try {
            if (Build.VERSION.SDK_INT >= 33 && ContextCompat.checkSelfPermission(getContext(),
                    "android.permission.POST_NOTIFICATIONS") != PackageManager.PERMISSION_GRANTED) {
                ActivityCompat.requestPermissions(getActivity(), new String[]{"android.permission.POST_NOTIFICATIONS"}, 4242);
            }
            Intent i = new Intent(getContext(), KlapService.class);
            i.putExtra("text", call.getString("text", "Chamada em andamento"));
            ContextCompat.startForegroundService(getContext(), i);
            callActive = true;
            call.resolve();
        } catch (Exception e) {
            call.reject(String.valueOf(e.getMessage()));
        }
    }

    @PluginMethod
    public void stopCall(PluginCall call) {
        callActive = false;
        KlapService.bubbleClear();
        getContext().stopService(new Intent(getContext(), KlapService.class));
        call.resolve();
    }

    /* ---------- bolinha sobre outros apps ---------- */
    @PluginMethod
    public void bubbleCan(PluginCall call) {
        JSObject o = new JSObject();
        o.put("granted", KlapService.overlayOk(getContext()));
        call.resolve(o);
    }

    @PluginMethod
    public void bubbleAsk(PluginCall call) {
        try {
            Intent i = new Intent(Settings.ACTION_MANAGE_OVERLAY_PERMISSION, Uri.parse("package:" + getContext().getPackageName()));
            i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            getContext().startActivity(i);
        } catch (Exception e) { }
        call.resolve();
    }

    @PluginMethod
    public void bubbleOff(PluginCall call) {
        KlapService.bubbleClear();
        call.resolve();
    }

    @PluginMethod
    public void bubbleSet(PluginCall call) {
        try {
            String b64 = call.getString("img", "");
            boolean spk = call.getBoolean("speaking", false);
            if (b64 != null && b64.length() > 10) {
                byte[] d = Base64.decode(b64, Base64.DEFAULT);
                Bitmap b = BitmapFactory.decodeByteArray(d, 0, d.length);
                if (b != null) KlapService.bubbleSet(b, spk);
            }
        } catch (Exception e) { }
        call.resolve();
    }

    /* ---------- abrir link / salvar arquivo ---------- */
    @PluginMethod
    public void openUrl(PluginCall call) {
        try {
            Intent i = new Intent(Intent.ACTION_VIEW, Uri.parse(call.getString("url", "")));
            i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            getContext().startActivity(i);
        } catch (Exception e) { }
        call.resolve();
    }

    @PluginMethod
    public void saveUrl(PluginCall call) {
        try {
            String name = String.valueOf(call.getString("name", "arquivo")).replaceAll("[^A-Za-z0-9._ -]", "_");
            DownloadManager dm = (DownloadManager) getContext().getSystemService(Context.DOWNLOAD_SERVICE);
            DownloadManager.Request r = new DownloadManager.Request(Uri.parse(call.getString("url", "")));
            r.setTitle(name);
            r.setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED);
            r.setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, name);
            dm.enqueue(r);
            call.resolve();
        } catch (Exception e) {
            call.reject(String.valueOf(e.getMessage()));
        }
    }

    /* ---------- atualização do app (baixa o APK da release e abre o instalador) ---------- */
    static volatile String updState = "idle";
    static volatile int updPct = 0;
    static volatile String updErr = "";

    @PluginMethod
    public void updStart(final PluginCall call) {
        final String url = call.getString("url", "");
        final int expect = call.getInt("size", 0);
        if ("downloading".equals(updState)) { call.resolve(); return; }
        updState = "downloading"; updPct = 0; updErr = "";
        new Thread(new Runnable() {
            public void run() {
                try {
                    File dir = getContext().getExternalFilesDir("updates");
                    if (dir == null) throw new Exception("sem armazenamento");
                    dir.mkdirs();
                    File f = new File(dir, "klap-update.apk");
                    if (f.exists()) f.delete();
                    HttpURLConnection h = (HttpURLConnection) new URL(url).openConnection();
                    h.setConnectTimeout(20000);
                    h.setReadTimeout(30000);
                    h.setInstanceFollowRedirects(true);
                    int code = h.getResponseCode();
                    if (code != 200) throw new Exception("HTTP " + code);
                    int total = h.getContentLength();
                    if (total <= 0) total = expect;
                    InputStream in = h.getInputStream();
                    FileOutputStream out = new FileOutputStream(f);
                    byte[] buf = new byte[32768];
                    int r;
                    long got = 0;
                    while ((r = in.read(buf)) > 0) {
                        out.write(buf, 0, r);
                        got += r;
                        if (total > 0) updPct = (int) (got * 100 / total);
                    }
                    out.close();
                    in.close();
                    if (total > 0 && got < total) throw new Exception("download incompleto");
                    updPct = 100;
                    updState = "ready";
                } catch (Exception e) {
                    updErr = String.valueOf(e.getMessage());
                    updState = "error";
                }
            }
        }).start();
        call.resolve();
    }

    @PluginMethod
    public void updProgress(PluginCall call) {
        JSObject o = new JSObject();
        o.put("state", updState);
        o.put("pct", updPct);
        o.put("err", updErr);
        call.resolve(o);
    }

    @PluginMethod
    public void updInstall(PluginCall call) {
        try {
            Context c = getContext();
            JSObject o = new JSObject();
            if (Build.VERSION.SDK_INT >= 26 && !c.getPackageManager().canRequestPackageInstalls()) {
                Intent s = new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:" + c.getPackageName()));
                s.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                c.startActivity(s);
                o.put("needPerm", true);
                call.resolve(o);
                return;
            }
            File f = new File(c.getExternalFilesDir("updates"), "klap-update.apk");
            Uri u = FileProvider.getUriForFile(c, c.getPackageName() + ".klapfp", f);
            Intent i = new Intent(Intent.ACTION_VIEW);
            i.setDataAndType(u, "application/vnd.android.package-archive");
            i.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
            c.startActivity(i);
            o.put("ok", true);
            call.resolve(o);
        } catch (Exception e) {
            call.reject(String.valueOf(e.getMessage()));
        }
    }

    /* ---------- seletor próprio de fotos e arquivos ---------- */
    boolean hasMediaPerm() {
        Context c = getContext();
        if (Build.VERSION.SDK_INT >= 33) {
            if (ContextCompat.checkSelfPermission(c, "android.permission.READ_MEDIA_IMAGES") == PackageManager.PERMISSION_GRANTED) return true;
            return Build.VERSION.SDK_INT >= 34 && ContextCompat.checkSelfPermission(c, "android.permission.READ_MEDIA_VISUAL_USER_SELECTED") == PackageManager.PERMISSION_GRANTED;
        }
        return ContextCompat.checkSelfPermission(c, "android.permission.READ_EXTERNAL_STORAGE") == PackageManager.PERMISSION_GRANTED;
    }

    @PluginMethod
    public void mediaList(final PluginCall call) {
        if (hasMediaPerm()) { doList(call); return; }
        pendingList = call;
        final String[] perms = Build.VERSION.SDK_INT >= 33
                ? new String[]{"android.permission.READ_MEDIA_IMAGES", "android.permission.READ_MEDIA_VIDEO", "android.permission.READ_MEDIA_AUDIO", "android.permission.READ_MEDIA_VISUAL_USER_SELECTED"}
                : new String[]{"android.permission.READ_EXTERNAL_STORAGE"};
        getActivity().runOnUiThread(new Runnable() {
            public void run() { ActivityCompat.requestPermissions(getActivity(), perms, 4343); }
        });
    }

    static void onPerm(int code) {
        if (code != 4343) return;
        final PluginCall c = pendingList;
        pendingList = null;
        final KlapPlugin p = self;
        if (c == null || p == null) return;
        if (p.hasMediaPerm()) {
            new Thread(new Runnable() { public void run() { p.doList(c); } }).start();
        } else {
            JSObject o = new JSObject();
            o.put("denied", true);
            o.put("items", new JSArray());
            c.resolve(o);
        }
    }

    void doList(PluginCall call) {
        Cursor cur = null;
        try {
            String kind = call.getString("kind", "images");
            int limit = call.getInt("limit", 150);
            ContentResolver cr = getContext().getContentResolver();
            Uri base;
            if ("images".equals(kind)) {
                base = MediaStore.Images.Media.EXTERNAL_CONTENT_URI;
                cur = cr.query(base, new String[]{"_id", "_display_name", "_size", "mime_type", "date_added"}, null, null, "date_added DESC");
            } else {
                base = MediaStore.Files.getContentUri("external");
                cur = cr.query(base, new String[]{"_id", "_display_name", "_size", "mime_type", "date_added"},
                        "media_type != 1 AND mime_type IS NOT NULL AND _size > 0", null, "date_added DESC");
            }
            JSArray arr = new JSArray();
            int n = 0;
            while (cur != null && cur.moveToNext() && n < limit) {
                JSObject it = new JSObject();
                long id = cur.getLong(0);
                it.put("uri", ContentUris.withAppendedId(base, id).toString());
                it.put("name", cur.getString(1));
                it.put("size", cur.getLong(2));
                it.put("mime", cur.getString(3));
                it.put("date", cur.getLong(4));
                arr.put(it);
                n++;
            }
            JSObject o = new JSObject();
            o.put("items", arr);
            call.resolve(o);
        } catch (Exception e) {
            call.reject(String.valueOf(e.getMessage()));
        } finally {
            if (cur != null) cur.close();
        }
    }

    @PluginMethod
    public void mediaThumb(PluginCall call) {
        JSObject o = new JSObject();
        try {
            Uri uri = Uri.parse(call.getString("uri", ""));
            ContentResolver cr = getContext().getContentResolver();
            Bitmap b = null;
            if (Build.VERSION.SDK_INT >= 29) {
                try { b = cr.loadThumbnail(uri, new Size(220, 220), null); } catch (Exception e) { b = null; }
            }
            if (b == null) {
                try {
                    InputStream in = cr.openInputStream(uri);
                    BitmapFactory.Options op = new BitmapFactory.Options();
                    op.inJustDecodeBounds = true;
                    BitmapFactory.decodeStream(in, null, op);
                    in.close();
                    int ss = 1;
                    while (op.outWidth / ss > 440) ss *= 2;
                    BitmapFactory.Options o2 = new BitmapFactory.Options();
                    o2.inSampleSize = ss;
                    InputStream in2 = cr.openInputStream(uri);
                    b = BitmapFactory.decodeStream(in2, null, o2);
                    in2.close();
                } catch (Exception e) { b = null; }
            }
            if (b != null) {
                ByteArrayOutputStream bo = new ByteArrayOutputStream();
                b.compress(Bitmap.CompressFormat.JPEG, 70, bo);
                o.put("thumb", "data:image/jpeg;base64," + Base64.encodeToString(bo.toByteArray(), Base64.NO_WRAP));
            }
        } catch (Exception e) { }
        call.resolve(o);
    }

    @PluginMethod
    public void mediaUpload(final PluginCall call) {
        new Thread(new Runnable() {
            public void run() {
                try {
                    Uri uri = Uri.parse(call.getString("uri", ""));
                    String name = call.getString("name", "arquivo");
                    String mime = call.getString("mime", "application/octet-stream");
                    URL url = new URL(call.getString("url", "") + "?name=" + URLEncoder.encode(name, "UTF-8"));
                    HttpURLConnection h = (HttpURLConnection) url.openConnection();
                    h.setRequestMethod("POST");
                    h.setDoOutput(true);
                    h.setChunkedStreamingMode(0);
                    h.setConnectTimeout(20000);
                    h.setReadTimeout(60000);
                    h.setRequestProperty("Authorization", "Bearer " + call.getString("token", ""));
                    h.setRequestProperty("Content-Type", mime);
                    InputStream in = getContext().getContentResolver().openInputStream(uri);
                    OutputStream out = h.getOutputStream();
                    byte[] buf = new byte[16384];
                    int r;
                    long total = 0;
                    while ((r = in.read(buf)) > 0) {
                        total += r;
                        if (total > 8L * 1024 * 1024) { in.close(); h.disconnect(); call.reject("Arquivo grande demais (máximo 8 MB)."); return; }
                        out.write(buf, 0, r);
                    }
                    in.close();
                    out.close();
                    int code = h.getResponseCode();
                    InputStream rs = code >= 400 ? h.getErrorStream() : h.getInputStream();
                    ByteArrayOutputStream bo = new ByteArrayOutputStream();
                    int k;
                    while (rs != null && (k = rs.read(buf)) > 0) bo.write(buf, 0, k);
                    String body = bo.toString("UTF-8");
                    if (code >= 400) { call.reject("Falha ao enviar (" + code + ")."); return; }
                    call.resolve(new JSObject(body));
                } catch (Exception e) {
                    call.reject("Falha ao enviar: " + e.getMessage());
                }
            }
        }).start();
    }
}
'''
ACTIVITY = '''package __PKG__;

import android.app.PictureInPictureParams;
import android.content.res.Configuration;
import android.os.Build;
import android.os.Bundle;
import android.util.Rational;
import android.webkit.WebView;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(KlapPlugin.class);
        super.onCreate(savedInstanceState);
        if (getIntent() != null && getIntent().getData() != null) KlapPlugin.pendingLink = getIntent().getData().toString();
    }

    @Override
    protected void onNewIntent(android.content.Intent intent) {
        super.onNewIntent(intent);
        if (intent != null && intent.getData() != null && getBridge() != null && getBridge().getWebView() != null) {
            String u = org.json.JSONObject.quote(intent.getData().toString());
            getBridge().getWebView().evaluateJavascript("window.__link&&window.__link(" + u + ")", null);
        }
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grantResults) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        KlapPlugin.onPerm(requestCode);
    }

    @Override
    public void onUserLeaveHint() {
        super.onUserLeaveHint();
        if (KlapPlugin.callActive && Build.VERSION.SDK_INT >= 26 && !KlapService.overlayOk(this)) {
            try {
                enterPictureInPictureMode(new PictureInPictureParams.Builder()
                        .setAspectRatio(new Rational(KlapPlugin.pipW, KlapPlugin.pipH)).build());
            } catch (Exception e) { }
        }
    }

    @Override
    public void onPictureInPictureModeChanged(boolean inPip, Configuration cfg) {
        super.onPictureInPictureModeChanged(inPip, cfg);
        if (getBridge() != null && getBridge().getWebView() != null) {
            getBridge().getWebView().evaluateJavascript("window.__pip&&window.__pip(" + (inPip ? "true" : "false") + ")", null);
        }
    }

    @Override
    public void onPause() {
        super.onPause();
        if (KlapPlugin.callActive) {
            KlapService.bubbleShow(true);
            if (getBridge() != null && getBridge().getWebView() != null) {
                WebView w = getBridge().getWebView();
                w.onResume();
                w.resumeTimers();
            }
        }
    }

    @Override
    public void onResume() {
        super.onResume();
        KlapService.bubbleShow(false);
    }

    @Override
    public void onDestroy() {
        if (isFinishing()) {
            KlapPlugin.callActive = false;
            KlapService.bubbleShow(false);
            try { stopService(new android.content.Intent(this, KlapService.class)); } catch (Exception e) { }
        }
        super.onDestroy();
    }
}
'''
FP = """package __PKG__;

import androidx.core.content.FileProvider;

public class KlapFileProvider extends FileProvider {
}
"""
for name, src in (("KlapFileProvider.java", FP), ("KlapService.java", SERVICE), ("KlapPlugin.java", PLUGIN), ("MainActivity.java", ACTIVITY)):
    open(os.path.join(base, name), "w", encoding="utf-8").write(src.replace("__PKG__", PKG))
print("android ok:", PKG)

# ---- ícones do app (K branco em caixa roxa) ----
import shutil
res = "android/app/src/main/res"
for d in ["mdpi", "hdpi", "xhdpi", "xxhdpi", "xxxhdpi"]:
    out = os.path.join(res, "mipmap-" + d)
    os.makedirs(out, exist_ok=True)
    for f in ["ic_launcher.png", "ic_launcher_round.png", "ic_launcher_foreground.png"]:
        src = os.path.join("icons", d, f)
        if os.path.exists(src):
            shutil.copyfile(src, os.path.join(out, f))
os.makedirs(os.path.join(res, "values"), exist_ok=True)
open(os.path.join(res, "values", "ic_launcher_background.xml"), "w", encoding="utf-8").write(
    '<?xml version="1.0" encoding="utf-8"?>\n<resources>\n    <color name="ic_launcher_background">#6757F0</color>\n</resources>\n')
print("icones android ok")
