ipverify_wifi
================

Application Version
===================
1.6.2


NCOS Devices Supported
======================
ALL


External Requirements
=====================
None


Application Purpose
===================
WiFi enabled when IPVerify Test "Wifi" passes

Create IPVerify test with "Wifi" in the name. Not case sensitive.

Behavior
========
- WiFi starts disabled.
- If no IPVerify test with "Wifi" in its name exists, WiFi stays disabled and the app logs one message, then checks again every 10 seconds.
- WiFi is enabled while the test passes and disabled when it fails. The app only changes WiFi and logs when the state changes.
- On an unexpected error, the app logs it, disables WiFi and retries after 30 seconds.