p = "android/app/src/main/AndroidManifest.xml"
s = open(p, encoding="utf-8").read()
perms = ('<uses-permission android:name="android.permission.RECORD_AUDIO" />\n'
         '    <uses-permission android:name="android.permission.MODIFY_AUDIO_SETTINGS" />\n'
         '    <uses-permission android:name="android.permission.INTERNET" />\n'
         '    <uses-permission android:name="android.permission.CAMERA" />\n    ')
if "RECORD_AUDIO" not in s:
    s = s.replace("<application", perms + "<application", 1)
open(p, "w", encoding="utf-8").write(s)
print("manifest ok")
