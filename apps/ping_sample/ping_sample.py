# ping_sample - example of cp.ping_host() from cp.py

import time

import cp


def main():
    cp.log('Starting...')
    try:
        cp.wait_for_wan_connection()
        result = cp.ping_host('8.8.8.8', count=4)
        cp.log(f'Output: {result}')
    except Exception as e:
        cp.log(f'Error pinging: {e}')

    # package.ini has restart=true, so exiting would relaunch the app every
    # few seconds. Park here instead.
    while True:
        time.sleep(3600)


if __name__ == '__main__':
    main()
