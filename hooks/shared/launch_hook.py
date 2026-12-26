"""Signal compatibility before the Windows launcher sends an event."""

import sys


def run():
    if not (3, 10) <= sys.version_info < (4,):
        sys.exit(1)
    entry = sys.argv[1]
    if entry == "context_hook.py":
        from context_hook import main
        print("tokenless-ready", flush=True)
        main()
    else:
        from hook_entry import main
        operation = {"rewrite_hook.py": "pre_tool", "compress_response_hook.py": "post_tool"}[entry]
        print("tokenless-ready", flush=True)
        main(operation)


if __name__ == "__main__":
    run()
