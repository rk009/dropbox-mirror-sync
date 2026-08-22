# Dropbox Mirror Sync

Personal Obsidian plugin for exact push/pull mirroring and state-based two-way sync.

Vault files are synchronized inside a folder named after the current Obsidian vault in the Dropbox app folder. The folder is created automatically when needed.

## Dropbox app setup

1. Create a scoped Dropbox app using **App folder** access.
2. Enable `account_info.read`, `files.metadata.read`, `files.content.read`, and `files.content.write`.
3. Add `obsidian://dropbox-mirror-sync-auth` to the app's **Redirect URIs**.
4. Enter the app key in the plugin settings, select **認証URLを表示**, and open the displayed URL. After approval, Dropbox redirects automatically back to Obsidian and the plugin stores the offline refresh token.
5. Alternatively, for a quick test, generate an access token in the Dropbox App Console and paste it into the plugin settings.
6. A refresh token can also be entered manually. The authorization URL has this shape:

   `https://www.dropbox.com/oauth2/authorize?client_id=APP_KEY&response_type=code&token_access_type=offline`

   Exchange the returned code at `https://api.dropboxapi.com/oauth2/token` with `grant_type=authorization_code`, the code, app key, and app secret.

The credentials and sync history are stored in `.obsidian/plugins/dropbox-mirror-sync/data.json`. That file is always excluded from synchronization even when `.obsidian` syncing is enabled.

Use **Dropbox認証を解除** in the plugin settings to revoke the token at Dropbox and clear the locally stored tokens and sync history. The app key remains available for reconnecting.

## Sync behavior

- **Push** makes Dropbox match the local vault, including remote deletion.
- **Pull** makes the local vault match Dropbox, including local deletion.
- **Two-way** compares both sides with the last successful snapshot. If a file existed on both sides at that snapshot and is now missing on one side, deletion wins and propagates even when the surviving copy's metadata changed. On the first run it creates a union without propagating deletions.

Files at the same path are compared using file size and modification timestamp; file contents are not hashed. Uploads preserve the local timestamp in Dropbox. Because mobile operating systems do not let Obsidian restore an arbitrary filesystem timestamp reliably, downloads retain Dropbox's `client_modified` as a logical timestamp in the plugin's sync history.

Push and pull are intentionally destructive mirror operations. Keep Dropbox version history or another backup available while testing.
