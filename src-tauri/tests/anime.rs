use anyhow::anyhow;
use axum::body::{Body, Bytes};
use axum::http::{Method, Uri};
use axum::response::Response;
use axum::Router;
use serde_json::{json, Value};
use tokio::net::TcpListener;

use streami_lib::anime::{self, AnimeListOptions};

fn json_response(value: Value) -> Response {
  Response::builder()
    .status(200)
    .header("content-type", "application/json")
    .body(Body::from(value.to_string()))
    .unwrap()
}

fn error_response(status: u16, message: &str) -> Response {
  Response::builder()
    .status(status)
    .header("content-type", "application/json")
    .body(Body::from(
      json!({ "errors": [{ "message": message }] }).to_string(),
    ))
    .unwrap()
}

async fn mock(method: Method, uri: Uri, body: Bytes) -> Response {
  if method == Method::POST {
    let payload: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
    let query = payload.get("query").and_then(Value::as_str).unwrap_or("");
    let variables = payload.get("variables").cloned().unwrap_or(Value::Null);
    if query.contains("pageInfo") {
      let page = variables.get("page").and_then(Value::as_u64).unwrap_or(0);
      let search = variables.get("search").and_then(Value::as_str).unwrap_or("");
      let genre = variables.get("genre").and_then(Value::as_str).unwrap_or("");
      let sort = variables
        .get("sort")
        .and_then(Value::as_array)
        .and_then(|values| values.first())
        .and_then(Value::as_str)
        .unwrap_or("");
      if page == 2 && search == "naruto" && genre == "Action" && sort == "SCORE_DESC" {
        return json_response(json!({
          "data": {
            "Page": {
              "pageInfo": { "hasNextPage": true },
              "media": [
                {
                  "id": 20,
                  "title": { "english": "Naruto", "romaji": "NARUTO" },
                  "startDate": { "year": 2002 },
                  "coverImage": {
                    "large": "https://s4.anilist.co/large.jpg",
                    "medium": "https://s4.anilist.co/medium.jpg"
                  },
                  "averageScore": 84,
                  "episodes": 220,
                  "format": "TV"
                },
                { "title": { "romaji": "Broken" } }
              ]
            }
          }
        }));
      }
      if page == 1 && search.is_empty() && genre.is_empty() && sort == "POPULARITY_DESC" {
        return json_response(json!({
          "data": {
            "Page": {
              "pageInfo": { "hasNextPage": false },
              "media": [
                {
                  "id": 1,
                  "title": { "english": "Your Name", "romaji": "Kimi no Na wa" },
                  "startDate": { "year": 2016 },
                  "coverImage": { "medium": "https://s4.anilist.co/medium.jpg" },
                  "averageScore": 85,
                  "episodes": 1,
                  "format": "MOVIE"
                }
              ]
            }
          }
        }));
      }
      return error_response(400, "unexpected list variables");
    }
    if query.contains("Media(id") {
      let id = variables.get("id").and_then(Value::as_i64).unwrap_or(0);
      return match id {
        20 => json_response(json!({
          "data": {
            "Media": {
              "id": 20,
              "title": { "english": "Naruto", "romaji": "NARUTO -ナルト-" },
              "description": "A <b>ninja</b> story.<br>Believe it &amp; more.",
              "startDate": { "year": 2002 },
              "coverImage": { "large": "https://s4.anilist.co/large.jpg" },
              "averageScore": 84,
              "episodes": 3,
              "format": "TV",
              "genres": ["Action", "Adventure"],
              "duration": 24
            }
          }
        })),
        2 => json_response(json!({
          "data": {
            "Media": {
              "id": 2,
              "title": { "english": "Your Name", "romaji": "Kimi no Na wa" },
              "description": null,
              "startDate": { "year": 2016 },
              "coverImage": { "medium": "https://s4.anilist.co/medium.jpg" },
              "averageScore": 85,
              "episodes": 1,
              "format": "MOVIE",
              "genres": ["Drama", "Romance"],
              "duration": 106
            }
          }
        })),
        _ => error_response(404, "not found"),
      };
    }
    return error_response(400, "unexpected query");
  }

  let path = percent_encoding::percent_decode_str(uri.path())
    .decode_utf8_lossy()
    .to_string();
  match path.as_str() {
    "/catalog/series/top/search=Naruto.json" => json_response(json!({
      "metas": [
        {
          "id": "tt0409591",
          "type": "series",
          "name": "Naruto",
          "releaseInfo": "2002–2007"
        }
      ]
    })),
    "/catalog/movie/top/search=Your Name.json" => json_response(json!({
      "metas": [
        {
          "id": "tt5311514",
          "type": "movie",
          "name": "Your Name.",
          "releaseInfo": "2016"
        }
      ]
    })),
    _ => error_response(404, "not found"),
  }
}

#[tokio::test]
async fn anime_lists_and_resolves_imdb() -> anyhow::Result<()> {
  let listener = TcpListener::bind("127.0.0.1:0").await?;
  let port = listener.local_addr()?.port();
  let router = Router::new().fallback(mock);
  tokio::spawn(async move {
    let _ = axum::serve(listener, router).await;
  });
  std::env::set_var("STREAMI_ANILIST_API", format!("http://127.0.0.1:{port}/"));
  std::env::set_var("STREAMI_CINEMETA_BASE", format!("http://127.0.0.1:{port}"));

  let page = anime::list_page(AnimeListOptions {
    search: Some("naruto".to_string()),
    sort: Some("score".to_string()),
    page: Some(2),
    genre: Some("Action".to_string()),
  })
  .await
  .map_err(anyhow::Error::msg)?;
  let items = page["items"].as_array().ok_or_else(|| anyhow!("items missing"))?;
  assert_eq!(items.len(), 1);
  assert_eq!(items[0]["id"], "anilist:20");
  assert_eq!(items[0]["type"], "series");
  assert_eq!(items[0]["name"], "Naruto");
  assert_eq!(items[0]["year"], "2002");
  assert_eq!(items[0]["poster"], "https://s4.anilist.co/large.jpg");
  assert_eq!(items[0]["rating"], "8.4");
  assert_eq!(items[0]["episodes"], 220);
  assert_eq!(items[0]["format"], "TV");
  assert_eq!(page["hasMore"], true);
  assert_eq!(page["page"], 2);

  let list = anime::list(AnimeListOptions::default())
    .await
    .map_err(anyhow::Error::msg)?;
  let items = list.as_array().ok_or_else(|| anyhow!("list missing"))?;
  assert_eq!(items.len(), 1);
  assert_eq!(items[0]["id"], "anilist:1");
  assert_eq!(items[0]["type"], "movie");
  assert_eq!(items[0]["name"], "Your Name");
  assert_eq!(items[0]["poster"], "https://s4.anilist.co/medium.jpg");
  assert_eq!(items[0]["rating"], "8.5");

  let series = anime::meta("anilist:20")
    .await
    .map_err(anyhow::Error::msg)?;
  assert_eq!(series["id"], "anilist:20");
  assert_eq!(series["type"], "series");
  assert_eq!(series["name"], "Naruto");
  assert_eq!(series["year"], "2002");
  assert_eq!(series["description"], "A ninja story. Believe it & more.");
  assert_eq!(series["genres"].as_array().map(|values| values.len()), Some(2));
  assert_eq!(series["rating"], "8.4");
  assert_eq!(series["runtime"], "24 min");
  assert_eq!(series["imdbId"], "tt0409591");
  assert_eq!(series["imdbType"], "series");
  let videos = series["videos"].as_array().ok_or_else(|| anyhow!("videos missing"))?;
  assert_eq!(videos.len(), 3);
  assert_eq!(videos[0]["id"], "tt0409591:1:1");
  assert_eq!(videos[0]["season"], 1);
  assert_eq!(videos[0]["episode"], 1);
  assert_eq!(videos[0]["name"], "Episode 1");
  assert_eq!(videos[2]["id"], "tt0409591:1:3");

  let movie = anime::meta("anilist:2")
    .await
    .map_err(anyhow::Error::msg)?;
  assert_eq!(movie["id"], "anilist:2");
  assert_eq!(movie["type"], "movie");
  assert_eq!(movie["name"], "Your Name");
  assert_eq!(movie["description"], "");
  assert_eq!(movie["rating"], "8.5");
  assert_eq!(movie["runtime"], "106 min");
  assert_eq!(movie["imdbId"], "tt5311514");
  assert_eq!(movie["imdbType"], "movie");
  assert_eq!(movie["videos"].as_array().map(|values| values.len()), Some(0));

  assert!(anime::meta("bad").await.is_err());
  assert!(anime::meta("anilist:999").await.is_err());
  Ok(())
}
