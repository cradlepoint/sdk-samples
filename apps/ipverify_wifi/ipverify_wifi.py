# ipverify_wifi - WiFi enabled when IPVerify Test "Wifi" passes, otherwise disabled.
import cp
import time
from typing import Optional

TEST_NAME = 'wifi'      # Uses the IPVerify test with this in its name. Not case sensitive.
CHECK_INTERVAL = 1      # Seconds between checks while a test is found.
WAIT_INTERVAL = 10      # Seconds between checks while no test is configured.
RETRY_INTERVAL = 30     # Seconds to wait after an unexpected error.

wifi_enabled = None     # Last WiFi state this app set: None, True or False.
last_status = None      # Last status message logged, so repeats stay quiet.


def log_status(message: str) -> None:
    """Log a status message only when it differs from the last one."""
    global last_status
    if message != last_status:
        cp.log(message)
        last_status = message


def set_wifi(enabled: bool, reason: str) -> None:
    """Turn WiFi on or off, but only when the state actually changes."""
    global wifi_enabled
    if wifi_enabled == enabled:
        return
    try:
        cp.put('control/wlan/enable', enabled)
        wifi_enabled = enabled
        cp.log('{}  WiFi {}.'.format(reason, 'enabled' if enabled else 'disabled'))
    except Exception as e:
        cp.log('Could not {} WiFi: {}'.format('enable' if enabled else 'disable', e))


def find_test_id(tests: list) -> Optional[str]:
    """Return the _id_ of the first IPVerify test with TEST_NAME in its name, or None."""
    for test in tests:
        name = str(test.get('name') or '').lower()
        if TEST_NAME in name:
            return test.get('_id_')
    return None


cp.log('Starting...')
set_wifi(False, 'Initializing.')

while True:
    try:
        tests = cp.get('config/identities/ipverify')
        if tests is None:
            log_status('Router config unavailable, retrying in 5s.')
            time.sleep(5)
            continue

        test_id = find_test_id(tests)
        if not test_id:
            log_status('No IPVerify test with "{}" in its name. Create one to control WiFi. '
                       'Checking every {}s.'.format(TEST_NAME, WAIT_INTERVAL))
            set_wifi(False, 'No IPVerify test found.')
            time.sleep(WAIT_INTERVAL)
            continue

        log_status('Monitoring IPVerify test {}.'.format(test_id))
        test_pass = cp.get('status/ipverify/{}/pass'.format(test_id))
        if test_pass:
            set_wifi(True, 'IPVerify test passed.')
        else:
            set_wifi(False, 'IPVerify test failed.')
        time.sleep(CHECK_INTERVAL)
    except Exception as e:
        cp.log('Error checking IPVerify test: {}: {}'.format(type(e).__name__, e))
        set_wifi(False, 'Error checking IPVerify test.')
        time.sleep(RETRY_INTERVAL)
