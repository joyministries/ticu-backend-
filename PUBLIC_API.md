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
| `currency` | `USD` | Currency for the top-level `price`, `original_price`, and `discount_amount` fields. All prices are still returned in `prices` and `sale_prices`. |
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
      "price": 7.19,
      "original_price": 8.99,
      "discount_percent": 20,
      "discount_amount": 1.8,
      "is_discounted": true,
      "currency": "USD",
      "prices": {
        "USD": 8.99,
        "ZAR": 163.62,
        "KES": 1160
      },
      "sale_prices": {
        "USD": 7.19,
        "ZAR": 130.9,
        "KES": 928
      },
      "is_new": true,
      "new_until": "2027-01-14T07:25:34.000Z",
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
- `price` is the amount to display and charge in the requested currency. It already includes the book's percentage discount.
- `original_price` is the pre-discount price in the requested currency. Use it for a struck-through price next to `price`.
- `prices` holds the original list price by currency; `sale_prices` holds the discounted price by currency. Use `sale_prices[currency]` when rendering a currency other than the one you requested.
- `discount_percent` is `0` when a book has no discount, and is capped at `90`.
- `is_new` is `true` for 30 days after the book's `created_at`. `new_until` is the exact expiry timestamp if you want to render a "New" badge and hide it later.
- The backend recalculates the discounted price again when an order is created. Never send a client-side price as the amount to charge.
- `cover_url` points at the storefront asset host. If that host changes, set `ASSET_BASE_URL` on the backend to the new public asset origin.
- `GET /api/items` also exists and returns cover URLs, but `/api/public/books` is the intended public storefront feed because it excludes internal fields and returns the normalized `title`, discounted `price`, and new-arrival marker.
