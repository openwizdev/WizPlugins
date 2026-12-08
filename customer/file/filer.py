"""Customer loop bug and security advisory filer (stub for RED proof)."""
import sys

sys.dont_write_bytecode = True


def main():
    sys.stdin.buffer.read()
    print("not implemented", file=sys.stderr)
    return 1


if __name__ == "__main__":
    sys.exit(main())
