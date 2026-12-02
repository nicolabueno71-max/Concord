import json, os

cfg = json.load(open("capacitor.config.json"))
PKG = cfg["appId"]
base = "android/app/src/main/java/" + PKG.replace(".", "/")
os.makedirs(base, exist_ok=True)

# ---- AndroidManifest.xml ----
p = "android/app/src/main/AndroidManifest.xml"
s = open(p, encoding="utf-8").read()
perms = ["RECORD_AUDIO", "MODIFY_AUDIO_SETTINGS", "INTERNET", "CAMERA", "FOREGROUND_SERVICE",
         "FOREGROUND_SERVICE_MICROPHONE", "FOREGROUND_SERVICE_MEDIA_PLAYBACK", "POST_NOTIFICATIONS", "WAKE_LOCK"]
add = "".join('<uses-permission android:name="android.permission.%s" />\n    ' % x
              for x in perms if ("android.permission." + x) not in s)
s = s.replace("<application", add + "<application", 1)
if "supportsPictureInPicture" not in s:
    s = s.replace("<activity", '<activity android:supportsPictureInPicture="true"', 1)
if "android:scheme=\"klap\"" not in s:
    s = s.replace("</activity>",
        '<intent-filter><action android:name="android.intent.action.VIEW" /><category android:name="android.intent.category.DEFAULT" />'
        '<category android:name="android.intent.category.BROWSABLE" /><data android:scheme="klap" android:host="invite" /></intent-filter>\n        </activity>', 1)
if "KlapService" not in s:
    s = s.replace("</application>",
        '<service android:name=".KlapService" android:exported="false" '
        'android:foregroundServiceType="microphone|mediaPlayback" />\n    </application>', 1)
open(p, "w", encoding="utf-8").write(s)

# ---- Java ----
SERVICE = '''package __PKG__;

import android.Manifest;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.content.pm.ServiceInfo;
import android.os.Build;
import android.os.IBinder;
import androidx.core.app.NotificationCompat;
import androidx.core.content.ContextCompat;

public class KlapService extends Service {
    static final String CH = "klap_call";

    @Override
    public IBinder onBind(Intent intent) { return null; }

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

import android.content.Intent;
import android.content.pm.PackageManager;
import android.os.Build;
import androidx.core.app.ActivityCompat;
import androidx.core.content.ContextCompat;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

@CapacitorPlugin(name = "Klap")
public class KlapPlugin extends Plugin {
    public static volatile boolean callActive = false;
    public static volatile int pipW = 3, pipH = 4;
    public static volatile String pendingLink = null;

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
        getContext().stopService(new Intent(getContext(), KlapService.class));
        call.resolve();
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
    public void onUserLeaveHint() {
        super.onUserLeaveHint();
        if (KlapPlugin.callActive && Build.VERSION.SDK_INT >= 26) {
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
        if (KlapPlugin.callActive && getBridge() != null && getBridge().getWebView() != null) {
            WebView w = getBridge().getWebView();
            w.onResume();
            w.resumeTimers();
        }
    }
}
'''
for name, src in (("KlapService.java", SERVICE), ("KlapPlugin.java", PLUGIN), ("MainActivity.java", ACTIVITY)):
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
