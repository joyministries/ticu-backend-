# TICU Public Books API

No authentication required. CORS is open, so another web or mobile app can call these endpoints directly.

Base URL: `https://ticu-backend.vercel.app`

## List books

```http
GET /api/public/books
```

### Query parameters

| Parameter | Default | Description |
|---|---|---|
| `currency` | `USD` | Currency for the top-level `price` field. All prices are still returned in `prices`. |
| `limit` | `50` | Number of books to return. |
| `offset` | `0` | Pagination offset. |
| `search` | — | Matches title or description. |
| `category_id` | — | Filter to a category. |

### Example

```bash
curl "https://ticu-backend.vercel.app/api/public/books?currency=USD&limit=20"
```

### Response shape

```json
{
  "success": true,
  "data": [
    {
      "id": 22,
      "title": "The Baptism in the Holy Spirit",
      "author": "Jeff van Wyk",
      "description": "Full description…",
      "short_description": "Experiencing God's supernatural power",
      "price": 8.99,
      "currency": "USD",
      "prices": {
        "USD": 8.99,
        "ZAR": 163.62,
        "KES": 1160
      },
      "cover_url": "https://ticu-frontend.vercel.app/covers/The_Baptism_in_the_Holy_Spirit.webp",
      "cover_path": "https://ticu-frontend.vercel.app/covers/The_Baptism_in_the_Holy_Spirit.webp",
      "format": "PDF",
      "categories": [{ "id": 1, "name": "Theology" }],
      "isbn": null,
      "page_count": 49,
      "language": "en",
      "file_size_mb": 0.89,
      "is_free": 0,
      "is_featured": 1,
      "is_active": 1,
      "created_at": "…",
      "updated_at": "…"
    }
  ]
}
```

Use `cover_url` (or the identical `cover_path`) as the book image URL. It is already an absolute, URL-encoded URL that the other app can render directly:

```html
<img src="https://ticu-frontend.vercel.app/covers/The_Baptism_in_the_Holy_Spirit.webp" alt="The Baptism in the Holy Spirit" />
```

## Single book

```http
GET /api/public/books/:id
```

Optional query: `?currency=USD`. Returns the same book fields under `data`.

```bash
curl "https://ticu-backend.vercel.app/api/public/books/22?currency=USD"
```

## Categories

```http
GET /api/public/categories
```

Returns category `id`, `name`, `description`, and `color`, for filter menus.

## Notes

- Only books with `is_active = 1` are returned.
- `cover_url` points at the storefront asset host. If that host changes, set `ASSET_BASE_URL` on the backend to the new public asset origin.
- `GET /api/items` also exists and returns cover URLs, but `/api/public/books` is the intended public storefront feed because it excludes internal fields and returns the normalized `title` and `price`.
