package top.desktopdrop.app;

import android.content.ContentProvider;
import android.content.ContentValues;
import android.content.Context;
import android.database.Cursor;
import android.database.MatrixCursor;
import android.net.Uri;
import android.os.ParcelFileDescriptor;
import android.provider.OpenableColumns;

import java.io.File;
import java.io.FileNotFoundException;
import java.io.IOException;

/**
 * Minimal zero-dependency {@link ContentProvider} that safely exposes cached update APKs
 * to the Android package installer without requiring AndroidX FileProvider.
 */
public class ApkFileProvider extends ContentProvider {

    public static final String AUTHORITY = "top.desktopdrop.app.apkprovider";
    private static final String UPDATES_SEGMENT = "updates";
    private static final String APK_MIME = "application/vnd.android.package-archive";

    public static Uri buildUri(Context context, File file) {
        String auth = context.getPackageName() + ".apkprovider";
        return new Uri.Builder()
                .scheme("content")
                .authority(auth)
                .appendPath(UPDATES_SEGMENT)
                .appendPath(file.getName())
                .build();
    }

    @Override
    public boolean onCreate() {
        return true;
    }

    private File resolveTargetFile(Uri uri) throws FileNotFoundException {
        Context ctx = getContext();
        if (ctx == null || uri == null) {
            throw new FileNotFoundException("Missing context or URI");
        }
        String path = uri.getPath();
        if (path == null) {
            throw new FileNotFoundException("Empty URI path");
        }
        String prefix = "/" + UPDATES_SEGMENT + "/";
        if (!path.startsWith(prefix)) {
            throw new SecurityException("Disallowed path: " + path);
        }
        String name = path.substring(prefix.length());
        if (name.isEmpty() || name.contains("/") || name.contains("\\") || "..".equals(name)) {
            throw new SecurityException("Invalid update filename");
        }
        try {
            File baseDir = new File(ctx.getCacheDir(), UPDATES_SEGMENT).getCanonicalFile();
            File target = new File(baseDir, name).getCanonicalFile();
            String basePrefix = baseDir.getPath() + File.separator;
            if (!target.getPath().startsWith(basePrefix)) {
                throw new SecurityException("Path escapes cache updates directory");
            }
            if (!target.isFile()) {
                throw new FileNotFoundException("Update APK not found: " + name);
            }
            return target;
        } catch (IOException e) {
            throw new FileNotFoundException("Failed to resolve update file");
        }
    }

    @Override
    public ParcelFileDescriptor openFile(Uri uri, String mode) throws FileNotFoundException {
        if (mode == null || !"r".equals(mode)) {
            throw new SecurityException("Read-only provider");
        }
        File file = resolveTargetFile(uri);
        return ParcelFileDescriptor.open(file, ParcelFileDescriptor.MODE_READ_ONLY);
    }

    @Override
    public String getType(Uri uri) {
        return APK_MIME;
    }

    @Override
    public Cursor query(Uri uri, String[] projection, String selection,
                        String[] selectionArgs, String sortOrder) {
        File file;
        try {
            file = resolveTargetFile(uri);
        } catch (FileNotFoundException e) {
            return null;
        }

        String[] cols = (projection != null && projection.length > 0)
                ? projection
                : new String[]{OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE};

        MatrixCursor cursor = new MatrixCursor(cols, 1);
        Object[] row = new Object[cols.length];
        for (int i = 0; i < cols.length; i++) {
            if (OpenableColumns.DISPLAY_NAME.equals(cols[i])) {
                row[i] = file.getName();
            } else if (OpenableColumns.SIZE.equals(cols[i])) {
                row[i] = file.length();
            }
        }
        cursor.addRow(row);
        return cursor;
    }

    @Override
    public Uri insert(Uri uri, ContentValues values) {
        throw new UnsupportedOperationException("Read-only provider");
    }

    @Override
    public int delete(Uri uri, String selection, String[] selectionArgs) {
        throw new UnsupportedOperationException("Read-only provider");
    }

    @Override
    public int update(Uri uri, ContentValues values, String selection, String[] selectionArgs) {
        throw new UnsupportedOperationException("Read-only provider");
    }
}
