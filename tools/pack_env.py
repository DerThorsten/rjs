"""Pack what R needs of a conda environment into one archive for the browser.

    python tools/pack_env.py <environment> <out.tar.gz> [--small]

The paths in the archive are those of the environment (lib/R/...); the loader
(src/rjs.js, the option `env`) puts them into the virtual file system.
--small: without help pages, demos, translations and fonts.
"""

import re
import sys
import tarfile
from pathlib import Path

WANTED = re.compile(r"^(lib/R/(etc|lib|library|modules|share)/|lib/[^/]+\.so$|fonts/)")
SMALL = re.compile(r"^(fonts/|lib/R/share/(texmf|licenses|Rd|sh|make|java)/|lib/R/library/translations/|lib/R/library/[^/]+/(help|html|doc|demo|po|tests|include)/)")


def main():
    prefix, out = Path(sys.argv[1]), Path(sys.argv[2])
    small = "--small" in sys.argv
    out.parent.mkdir(parents=True, exist_ok=True)
    count = 0
    with tarfile.open(out, "w:gz", format=tarfile.GNU_FORMAT, dereference=True) as tar:
        for path in sorted(prefix.rglob("*")):
            name = path.relative_to(prefix).as_posix()
            if not path.is_file() or not WANTED.match(name) or (small and SMALL.match(name)):
                continue
            tar.add(path, arcname=name)
            count += 1
    print(f"{out}: {count} files, {out.stat().st_size / 1e6:.1f} MB")


if __name__ == "__main__":
    main()
