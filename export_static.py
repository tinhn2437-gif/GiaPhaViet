from pathlib import Path
import shutil


BASE_DIR = Path(__file__).resolve().parent
PUBLIC_DIR = BASE_DIR / "public"
OUT_DIR = BASE_DIR / "deploy-public"


def main():
    if OUT_DIR.exists():
        shutil.rmtree(OUT_DIR)
    shutil.copytree(PUBLIC_DIR, OUT_DIR)
    index_file = OUT_DIR / "index.html"
    shutil.copy2(index_file, OUT_DIR / "admin.html")
    shutil.copy2(index_file, OUT_DIR / "platform.html")
    (OUT_DIR / ".nojekyll").write_text("", encoding="utf-8")
    print("Created deploy-public")


if __name__ == "__main__":
    main()
