import os
import zipfile

def zip_project(src_dir, zip_name):
    # Exclude these directories
    excludes = ['node_modules', 'venv', '.git', '__pycache__']
    
    with zipfile.ZipFile(zip_name, 'w', zipfile.ZIP_DEFLATED) as zipf:
        for root, dirs, files in os.walk(src_dir):
            # Prune excluded directories in-place so os.walk skips them
            dirs[:] = [d for d in dirs if d not in excludes]
            
            for file in files:
                # also don't zip .env to keep secrets safe, they should create their own
                if file == '.env' or file.endswith('.zip') or file.endswith('.py'):
                    continue
                file_path = os.path.join(root, file)
                arcname = os.path.relpath(file_path, src_dir)
                zipf.write(file_path, arcname)

if __name__ == "__main__":
    src = r'C:\Users\Yashas\Downloads\logitrust_fullstack\logitrust\logitrust'
    dst = r'C:\Users\Yashas\Downloads\logitrust_fullstack\logitrust_shareable.zip'
    print(f"Creating {dst}...")
    zip_project(src, dst)
    print("Done!")
