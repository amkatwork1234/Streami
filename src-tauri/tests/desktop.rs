use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use anyhow::{bail, Context};
use serde_json::json;
use uuid::Uuid;

use streami_lib::desktop::{
  acquire_instance, collect_magnet_urls, extract_magnet_url, valid_window_bounds_for_areas,
  InstanceAcquisition,
};

#[test]
fn magnet_links_extract_and_deduplicate() {
  assert_eq!(
    extract_magnet_url("magnet:?xt=urn:btih:ABCDEF&dn=Test"),
    Some("magnet:?xt=urn:btih:ABCDEF&dn=Test".to_string())
  );
  assert_eq!(
    extract_magnet_url("open magnet:?xt=urn:btih:ABCDEF \"quoted\""),
    Some("magnet:?xt=urn:btih:ABCDEF".to_string())
  );
  assert_eq!(extract_magnet_url("https://example.com"), None);
  assert_eq!(extract_magnet_url(""), None);

  let collected = collect_magnet_urls([
    "streami",
    "magnet:?xt=urn:btih:AAAA",
    "magnet:?xt=urn:btih:AAAA",
    "prefix magnet:?xt=urn:btih:BBBB suffix",
  ]);
  assert_eq!(
    collected,
    vec![
      "magnet:?xt=urn:btih:AAAA".to_string(),
      "magnet:?xt=urn:btih:BBBB".to_string()
    ]
  );
}

#[test]
fn window_bounds_validate_against_display_areas() {
  let area = (0.0, 0.0, 1920.0, 1080.0);
  assert_eq!(
    valid_window_bounds_for_areas(
      &json!({ "x": 100, "y": 100, "width": 1280, "height": 800 }),
      &[area]
    ),
    Some((100.0, 100.0, 1280.0, 800.0))
  );
  assert!(valid_window_bounds_for_areas(
    &json!({ "x": 3000, "y": 100, "width": 1280, "height": 800 }),
    &[area]
  )
  .is_none());
  assert!(valid_window_bounds_for_areas(
    &json!({ "x": 100, "y": 100, "width": 500, "height": 400 }),
    &[area]
  )
  .is_none());
  assert!(valid_window_bounds_for_areas(
    &json!({ "x": "bad", "y": 100, "width": 1280, "height": 800 }),
    &[area]
  )
  .is_none());
  assert!(valid_window_bounds_for_areas(
    &json!({ "x": -100, "y": -100, "width": 1280, "height": 800 }),
    &[area]
  )
  .is_some());
  assert!(valid_window_bounds_for_areas(
    &json!({ "x": 100, "y": 100, "width": 1280, "height": 800 }),
    &[]
  )
  .is_none());
}

#[test]
fn single_instance_forwards_magnets_and_recovers_stale_lock() -> anyhow::Result<()> {
  let root = std::env::temp_dir().join(format!("streami-desktop-test-{}", Uuid::new_v4()));
  std::fs::create_dir_all(&root)?;
  let received = Arc::new(Mutex::new(Vec::<Vec<String>>::new()));
  let received_clone = received.clone();
  let first = acquire_instance(&root, &[], move |magnets| {
    received_clone
      .lock()
      .unwrap_or_else(|error| error.into_inner())
      .push(magnets);
  })?;
  let lock = match first {
    InstanceAcquisition::Primary(lock) => lock,
    InstanceAcquisition::Secondary => bail!("first instance should be primary"),
  };
  assert!(root.join("instance.json").is_file());

  let magnet = "magnet:?xt=urn:btih:ABCDEF&dn=Test".to_string();
  let second = acquire_instance(&root, std::slice::from_ref(&magnet), |_| {})?;
  assert!(matches!(second, InstanceAcquisition::Secondary));

  let deadline = Instant::now() + Duration::from_secs(5);
  loop {
    let forwarded = received
      .lock()
      .unwrap_or_else(|error| error.into_inner())
      .iter()
      .any(|batch| batch == &vec![magnet.clone()]);
    if forwarded {
      break;
    }
    if Instant::now() > deadline {
      bail!("magnet was not forwarded to the primary instance");
    }
    std::thread::sleep(Duration::from_millis(20));
  }

  drop(lock);
  assert!(!root.join("instance.json").exists());

  std::fs::write(
    root.join("instance.json"),
    r#"{"pid":999999,"port":1,"token":"stale"}"#,
  )
  .context("write stale lock")?;
  let third = acquire_instance(&root, &[], |_| {})?;
  assert!(matches!(third, InstanceAcquisition::Primary(_)));
  drop(third);
  let _ = std::fs::remove_dir_all(&root);
  Ok(())
}
