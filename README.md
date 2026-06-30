# Cloud Clipboard

An online clipboard that only allows two devices to pair. Text is encrypted in the browser using the room key with AES-256-GCM; EdgeOne Pages Blob only stores the ciphertext temporarily and deletes it after the receiving end confirms delivery.

## Configuration

Set the following environment variables in your EdgeOne Pages project:

* `ACCESS_PASSWORD`: Leave empty for public access. If set, all devices must enter this password first. It does not replace the room key.
* `ROOM_TTL_SECONDS`: The expiration time for a room when no new text has been successfully delivered. Defaults to `600`.

Blob uses the `cloud-clipboard` namespace, which is created by `@edgeone/pages-blob` on the first request.

## Local Development

```powershell
npm install
$env:PAGES_SOURCE = 'skills'
edgeone pages dev
```

The Pages cloud functions and Blob environment must first be linked to the project in the EdgeOne console. `npm run build` can be used to build only the frontend assets.

## Scheduled Cleanup

`edgeone.json` registers `blob-cleanup`, which calls `POST /api/internal/cleanup` once per day at `03:15 UTC`.

## Note

* When the creator opens the root URL, they receive a QR code and a link. The first device to open the link automatically occupies the only second seat; subsequent visits are rejected.
* Each piece of text is encrypted in the browser before upload. After it is received and confirmed, the Blob object is deleted immediately.
* Only text with confirmed delivery extends the room TTL. After expiration, the room becomes logically invalid, and any remaining Blob objects are deleted by the next request or the daily cleanup task.
* Refreshing the browser clears the card history. The room credentials for the current browser session only are retained in `sessionStorage`.
