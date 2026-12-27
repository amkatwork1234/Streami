use anyhow::anyhow;
use axum::body::Body;
use axum::http::Uri;
use axum::response::Response;
use axum::Router;
use serde_json::{json, Value};
use tokio::net::TcpListener;

use streami_lib::catalog;

async fn mock(uri: Uri) -> Response {
  let path = percent_encoding::percent_decode_str(uri.path())
    .decode_utf8_lossy()
    .to_string();
  let body: Value = match path.as_str() {
    "/catalog/movie/top.json" => json!({
      "metas": [
        {
          "id": "tt0133093",
          "type": "movie",
          "name": "The Matrix",
          "releaseInfo": "1999",
          "poster": "https://images.metahub.space/poster/medium/tt0133093/img",
          "imdbRating": "8.7"
        },
        { "id": "not-an-imdb-id", "name": "Broken" }
      ],
      "hasMore": false
    }),
    "/catalog/movie/top/genre=Sci-Fi&skip=50.json" => json!({
      "metas": [
        {
          "id": "tt1375666",
          "type": "movie",
          "name": "Inception",
          "releaseInfo": "2010",
          "poster": "https://images.metahub.space/poster/medium/tt1375666/img",
          "imdbRating": 8.8
        }
      ],
      "hasMore": true
    }),
    "/catalog/movie/top/search=Matrix.json" => json!({
      "metas": [
        {
          "id": "tt0133093",
          "type": "movie",
          "name": "The Matrix",
          "releaseInfo": "1999",
          "poster": "https://images.metahub.space/poster/medium/tt0133093/img",
          "imdbRating": "8.7"
        }
      ]
    }),
    "/meta/movie/tt0133093.json" => json!({
      "meta": {
        "name": "The Matrix",
        "releaseInfo": "1999",
        "poster": "https://images.metahub.space/poster/medium/tt0133093/img",
        "background": "https://images.metahub.space/background/medium/tt0133093/img",
        "description": "A hacker learns the truth.",
        "runtime": "136 min",
        "imdbRating": "8.7",
        "genres": ["Action", "Sci-Fi"],
        "cast": ["Keanu Reeves", "Laurence Fishburne"],
        "director": ["Lana Wachowski", "Lilly Wachowski"],
        "videos": []
      }
    }),
    "/meta/series/tt0944947.json" => json!({
      "meta": {
        "name": "Game of Thrones",
        "releaseInfo": "2011–2019",
        "imdbRating": 9.2,
        "genres": ["Action"],
        "videos": [
          { "id": "tt0944947:1:2", "season": 1, "episode": 2, "name": "The Kingsroad", "released": "2011-04-24" },
          { "id": "tt0944947:1:1", "season": 1, "episode": 1, "name": "Winter Is Coming", "firstAired": "2011-04-17" },
          { "id": "bad", "season": 1, "episode": 3 }
        ]
      }
    }),
    "/stream/movie/tt0133093.json" => json!({
      "streams": [
        {
          "infoHash": "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
          "fileIdx": 0,
          "name": "Torrentio\n1080p",
          "title": "Movie.2024.1080p.WEB-DL\n👤 42 💾 1.5 GB ⚙️ YTS",
          "behaviorHints": { "filename": "Movie.2024.1080p.mp4" },
          "sources": ["tracker:udp://tracker.example:1337/announce", "dht:abc"]
        },
        {
          "infoHash": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
          "fileIdx": 0,
          "title": "duplicate"
        },
        {
          "infoHash": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
          "fileIdx": 1,
          "name": "Torrentio\n4K",
          "title": "Movie.2024.2160p.UHD\n👤 100 💾 8 GB ⚙️ RARBG",
          "behaviorHints": { "filename": "Movie.2024.2160p.mkv" },
          "sources": ["tracker:https://tracker.example/announce"]
        },
        { "infoHash": "not-a-hash", "title": "bad" }
      ]
    }),
    _ => {
      return Response::builder()
        .status(404)
        .body(Body::from("not found"))
        .unwrap();
    }
  };
  Response::builder()
    .status(200)
    .header("content-type", "application/json")
    .body(Body::from(body.to_string()))
    .unwrap()
}

#[tokio::test]
async fn catalog_parses_cinemeta_and_torrentio() -> anyhow::Result<()> {
  let listener = TcpListener::bind("127.0.0.1:0").await?;
  let port = listener.local_addr()?.port();
  let router = Router::new().fallback(mock);
  tokio::spawn(async move {
    let _ = axum::serve(listener, router).await;
  });
  std::env::set_var("STREAMI_CINEMETA_BASE", format!("http://127.0.0.1:{port}"));
  std::env::set_var("STREAMI_TORRENTIO_BASE", format!("http://127.0.0.1:{port}"));

  let page = catalog::list_page("movie", "top", "", 0).await.map_err(anyhow::Error::msg)?;
  let items = page["items"].as_array().ok_or_else(|| anyhow!("items missing"))?;
  assert_eq!(items.len(), 1);
  assert_eq!(items[0]["id"], "tt0133093");
  assert_eq!(items[0]["name"], "The Matrix");
  assert_eq!(items[0]["rating"], "8.7");
  assert_eq!(page["hasMore"], false);
  assert_eq!(page["nextSkip"], 2);

  let page = catalog::list_page("movie", "top", "Sci-Fi", 50).await.map_err(anyhow::Error::msg)?;
  assert_eq!(page["items"][0]["id"], "tt1375666");
  assert_eq!(page["items"][0]["rating"], "8.8");
  assert_eq!(page["hasMore"], true);
  assert_eq!(page["nextSkip"], 51);

  let search = catalog::search("movie", "Matrix", "").await.map_err(anyhow::Error::msg)?;
  assert_eq!(search.as_array().map(|items| items.len()), Some(1));
  assert_eq!(search[0]["id"], "tt0133093");

  let meta = catalog::meta("movie", "tt0133093").await.map_err(anyhow::Error::msg)?;
  assert_eq!(meta["name"], "The Matrix");
  assert_eq!(meta["year"], "1999");
  assert_eq!(meta["rating"], "8.7");
  assert_eq!(meta["runtime"], "136 min");
  assert_eq!(meta["genres"].as_array().map(|items| items.len()), Some(2));
  assert_eq!(meta["cast"].as_array().map(|items| items.len()), Some(2));
  assert_eq!(meta["director"].as_array().map(|items| items.len()), Some(2));
  assert_eq!(meta["videos"].as_array().map(|items| items.len()), Some(0));

  let series = catalog::meta("series", "tt0944947").await.map_err(anyhow::Error::msg)?;
  let videos = series["videos"].as_array().ok_or_else(|| anyhow!("videos missing"))?;
  assert_eq!(videos.len(), 2);
  assert_eq!(videos[0]["id"], "tt0944947:1:1");
  assert_eq!(videos[0]["released"], "2011-04-17");
  assert_eq!(videos[1]["id"], "tt0944947:1:2");
  assert_eq!(series["rating"], "9.2");

  let streams = catalog::streams("tt0133093").await.map_err(anyhow::Error::msg)?;
  let options = streams.as_array().ok_or_else(|| anyhow!("streams missing"))?;
  assert_eq!(options.len(), 2);
  assert_eq!(options[0]["infoHash"], "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb");
  assert_eq!(options[0]["quality"], "4K");
  assert_eq!(options[0]["seeders"], 100);
  assert_eq!(options[0]["sizeText"], "8 GB");
  assert_eq!(options[0]["provider"], "RARBG");
  assert_eq!(options[0]["fileName"], "Movie.2024.2160p.mkv");
  assert_eq!(options[0]["fileIdx"], 1);
  assert!(options[0]["magnet"].as_str().unwrap_or("").starts_with("magnet:?xt=urn:btih:bbbb"));
  assert!(options[0]["magnet"].as_str().unwrap_or("").contains("tr="));
  assert_eq!(options[1]["infoHash"], "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
  assert_eq!(options[1]["quality"], "1080p");
  assert_eq!(options[1]["seeders"], 42);
  assert_eq!(options[1]["sizeText"], "1.5 GB");
  assert_eq!(options[1]["provider"], "YTS");
  assert_eq!(options[1]["releaseName"], "Movie.2024.1080p.WEB-DL");

  assert!(catalog::list_page("bad", "top", "", 0).await.is_err());
  assert!(catalog::list_page("movie", "bad", "", 0).await.is_err());
  assert!(catalog::list_page("movie", "top", "bad!genre", 0).await.is_err());
  assert!(catalog::search("movie", "   ", "").await.is_err());
  assert!(catalog::meta("movie", "bad").await.is_err());
  assert!(catalog::streams("bad").await.is_err());
  Ok(())
}
