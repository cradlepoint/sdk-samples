# ping_sample - example of cp.ping_host() from cp.py

import time

import cp

HOST = '8.8.8.8'
INTERVAL = 10  # seconds between pings


def main():
    cp.log('Starting...')
    cp.wait_for_wan_connection()

    # package.ini has restart=true, so this loop must never exit.
    while True:
        try:
            result = cp.ping_host(HOST, count=4)
            cp.log(f'Output: {result}')
        except Exception as e:
            cp.log(f'Error pinging: {e}')
        time.sleep(INTERVAL)


if __name__ == '__main__':
    main()
