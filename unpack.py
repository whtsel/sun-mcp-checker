"""Extract a pinned portable archive into a newly created staging directory."""
import re
import shutil
import stat
import sys
from pathlib import Path, PurePosixPath
from zipfile import ZipFile

source, destination = sys.argv[1:]
root = Path(destination).resolve(strict=True)
with ZipFile(source) as archive:
    seen = set()
    entries = archive.infolist()
    if len(entries) > 12000 or sum(entry.file_size for entry in entries) > 800 * 1024 * 1024:
        raise ValueError('archive exceeds extraction budget')
    for entry in entries:
        name = entry.filename
        parts = PurePosixPath(name).parts
        if (not parts or name.startswith('/') or '\\' in name or any(
            component in ('.', '..') or any(ord(ch) < 32 or ch in ':<>|?*"' for ch in component)
            or component.endswith((' ', '.')) or re.fullmatch(r'(?i)(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:\..*)?', component)
            for component in name.rstrip('/').split('/')
        )):
            raise ValueError('unsafe archive path')
        folded = '/'.join(parts).casefold()
        if folded in seen or stat.S_IFMT(entry.external_attr >> 16) not in (0, stat.S_IFREG, stat.S_IFDIR):
            raise ValueError('duplicate or unsupported archive entry')
        seen.add(folded)
        target = root.joinpath(*parts)
        if not target.resolve().is_relative_to(root):
            raise ValueError('archive path escaped staging')
        if entry.is_dir():
            target.mkdir(parents=True, exist_ok=True)
        else:
            target.parent.mkdir(parents=True, exist_ok=True)
            with archive.open(entry) as original, target.open('xb') as output:
                shutil.copyfileobj(original, output)
