//! Stream Deck bridge.
//!
//! The official TC-Helicon GoXLR Stream Deck plugin (com.tchelicon.goxlr.sdPlugin) does not talk
//! to the Stream Deck software and to the GoXLR at the same time. Instead it opens a WebSocket
//! *server* on 127.0.0.1:6805 (path `/?GOXLRApp`) and waits for the official GoXLR App to connect
//! to it as a *client* (the "Connect to Stream Deck" button in the official App).
//!
//! Once the App is connected, the plugin simply forwards the Stream Deck SDK events of its two
//! actions (Profile Change and Routing Table Change) to the App, and forwards whatever the App
//! sends back (setState, getSettings, sendToPropertyInspector) to the Stream Deck software.
//!
//! This module makes the GoXLR Utility behave like the official App on that socket, so the
//! official plugin works unchanged.

use std::collections::{HashMap, VecDeque};
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use anyhow::{Context, Result, anyhow, bail};
use chrono::Local;
use directories::ProjectDirs;
use futures_util::{SinkExt, StreamExt};
use log::{debug, info, warn};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::sync::{RwLock, broadcast, mpsc, oneshot};
use tokio::time::{Instant, sleep, timeout};
use tokio_tungstenite::connect_async;
use tokio_tungstenite::tungstenite::Message;

use goxlr_ipc::{DaemonRequest, DaemonResponse, DaemonStatus, GoXLRCommand};
use goxlr_types::{InputDevice, OutputDevice};

use crate::PatchEvent;
use crate::primary_worker::DeviceSender;
use crate::servers::server_packet::handle_packet;
use crate::shutdown::Shutdown;

const ACTION_PROFILE: &str = "com.tchelicon.goxlr.profilechange";
const ACTION_ROUTING: &str = "com.tchelicon.goxlr.routingtable";

/// Stream Deck state index used for an "active" button (selected profile / enabled route).
const STATE_ACTIVE: u8 = 0;
const STATE_INACTIVE: u8 = 1;

const DEFAULT_HOST: &str = "127.0.0.1";
const DEFAULT_PORT: u16 = 6805;
const RETRY_INTERVAL: Duration = Duration::from_secs(5);
const CONNECT_TIMEOUT: Duration = Duration::from_secs(3);
const MAX_LOG_LINES: usize = 40;

// ---------------------------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
pub enum ConnectionStatus {
    Disabled,
    Searching,
    Connected,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StreamDeckSettings {
    pub host: String,
    pub port: u16,
    pub auto_connect: bool,
    /// Serial of the GoXLR to control. None = the first connected device.
    pub serial: Option<String>,
}

impl Default for StreamDeckSettings {
    fn default() -> Self {
        Self {
            host: DEFAULT_HOST.to_string(),
            port: DEFAULT_PORT,
            auto_connect: true,
            serial: None,
        }
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct StreamDeckState {
    pub status: ConnectionStatus,
    pub settings: StreamDeckSettings,
    pub url: String,
    pub last_error: Option<String>,
    pub connected_since: Option<String>,
    pub profile_buttons: usize,
    pub routing_buttons: usize,
    pub active_serial: Option<String>,
    pub log: VecDeque<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct SearchResult {
    pub found: bool,
    pub message: String,
}

pub enum StreamDeckCommand {
    /// Try to find and connect to the plugin right now.
    Search(oneshot::Sender<SearchResult>),
    Disconnect(oneshot::Sender<()>),
    UpdateSettings(StreamDeckSettings, oneshot::Sender<()>),
}

#[derive(Clone)]
pub struct StreamDeckHandle {
    pub tx: mpsc::Sender<StreamDeckCommand>,
    pub state: Arc<RwLock<StreamDeckState>>,
}

impl StreamDeckHandle {
    pub async fn get_state(&self) -> StreamDeckState {
        self.state.read().await.clone()
    }

    pub async fn search(&self) -> Result<SearchResult> {
        let (tx, rx) = oneshot::channel();
        self.tx
            .send(StreamDeckCommand::Search(tx))
            .await
            .map_err(|_| anyhow!("Stream Deck service is not running"))?;
        Ok(rx.await?)
    }

    pub async fn disconnect(&self) -> Result<()> {
        let (tx, rx) = oneshot::channel();
        self.tx
            .send(StreamDeckCommand::Disconnect(tx))
            .await
            .map_err(|_| anyhow!("Stream Deck service is not running"))?;
        Ok(rx.await?)
    }

    pub async fn update_settings(&self, settings: StreamDeckSettings) -> Result<()> {
        let (tx, rx) = oneshot::channel();
        self.tx
            .send(StreamDeckCommand::UpdateSettings(settings, tx))
            .await
            .map_err(|_| anyhow!("Stream Deck service is not running"))?;
        Ok(rx.await?)
    }
}

/// Creates the handle (used by the HTTP server) and the receiver (used by the service task).
pub fn create_streamdeck_handle() -> (StreamDeckHandle, mpsc::Receiver<StreamDeckCommand>) {
    let settings = load_settings();
    let (tx, rx) = mpsc::channel(16);
    let state = StreamDeckState {
        status: if settings.auto_connect {
            ConnectionStatus::Searching
        } else {
            ConnectionStatus::Disabled
        },
        url: build_url(&settings),
        settings,
        last_error: None,
        connected_since: None,
        profile_buttons: 0,
        routing_buttons: 0,
        active_serial: None,
        log: VecDeque::new(),
    };
    (
        StreamDeckHandle {
            tx,
            state: Arc::new(RwLock::new(state)),
        },
        rx,
    )
}

pub async fn spawn_streamdeck_service(
    handle: StreamDeckHandle,
    mut command_rx: mpsc::Receiver<StreamDeckCommand>,
    mut usb_tx: DeviceSender,
    broadcast_tx: broadcast::Sender<PatchEvent>,
    mut shutdown: Shutdown,
) {
    info!("Starting Stream Deck bridge service");
    let shared = handle.state.clone();

    // When true, we try to connect immediately (instead of waiting for the retry timer)
    let mut connect_now = shared.read().await.settings.auto_connect;
    let mut pending_search: Option<oneshot::Sender<SearchResult>> = None;

    loop {
        // ------------------------------------------------------------------ Not connected
        if !connect_now {
            let auto = shared.read().await.settings.auto_connect;
            tokio::select! {
                _ = shutdown.recv() => break,
                _ = sleep(RETRY_INTERVAL), if auto => { connect_now = true; }
                cmd = command_rx.recv() => {
                    match cmd {
                        None => break,
                        Some(StreamDeckCommand::Search(reply)) => {
                            pending_search = Some(reply);
                            connect_now = true;
                        }
                        Some(StreamDeckCommand::Disconnect(reply)) => {
                            // Stop searching until the user asks again
                            let mut settings = shared.read().await.settings.clone();
                            settings.auto_connect = false;
                            apply_settings(&shared, settings).await;
                            let _ = reply.send(());
                        }
                        Some(StreamDeckCommand::UpdateSettings(settings, reply)) => {
                            apply_settings(&shared, settings).await;
                            connect_now = shared.read().await.settings.auto_connect;
                            let _ = reply.send(());
                        }
                    }
                }
            }
            continue;
        }
        connect_now = false;

        // ------------------------------------------------------------------ Try to connect
        let url = shared.read().await.url.clone();
        let is_manual = pending_search.is_some();
        {
            let mut state = shared.write().await;
            state.status = ConnectionStatus::Searching;
        }
        if is_manual {
            push_log(&shared, format!("Ricerca Stream Deck su {url}")).await;
        }

        let attempt = timeout(CONNECT_TIMEOUT, connect_async(url.as_str())).await;
        let socket = match attempt {
            Ok(Ok((socket, _))) => socket,
            Ok(Err(e)) => {
                let msg = format!("Plugin GoXLR non trovato ({e})");
                fail_attempt(&shared, &mut pending_search, msg, is_manual).await;
                continue;
            }
            Err(_) => {
                let msg = String::from("Timeout durante la connessione al plugin");
                fail_attempt(&shared, &mut pending_search, msg, is_manual).await;
                continue;
            }
        };

        info!("Connected to the GoXLR Stream Deck plugin at {}", url);
        {
            let mut state = shared.write().await;
            state.status = ConnectionStatus::Connected;
            state.last_error = None;
            state.connected_since = Some(Local::now().format("%H:%M:%S").to_string());
        }
        push_log(
            &shared,
            String::from("Connesso al plugin GoXLR dello Stream Deck"),
        )
        .await;
        if let Some(reply) = pending_search.take() {
            let _ = reply.send(SearchResult {
                found: true,
                message: String::from("Stream Deck trovato e collegato"),
            });
        }

        // ------------------------------------------------------------------ Session
        let mut session = Session::new(shared.clone());
        let end = session
            .run(
                socket,
                &mut command_rx,
                &mut usb_tx,
                broadcast_tx.subscribe(),
                &mut shutdown,
            )
            .await;

        {
            let mut state = shared.write().await;
            state.status = if state.settings.auto_connect {
                ConnectionStatus::Searching
            } else {
                ConnectionStatus::Disabled
            };
            state.connected_since = None;
            state.profile_buttons = 0;
            state.routing_buttons = 0;
        }

        match end {
            SessionEnd::Shutdown => break,
            SessionEnd::UserDisconnect => {
                push_log(&shared, String::from("Disconnesso dallo Stream Deck")).await;
                let mut state = shared.write().await;
                state.status = ConnectionStatus::Disabled;
                // Don't immediately reconnect after a manual disconnect
                state.settings.auto_connect = false;
                save_settings(&state.settings);
            }
            SessionEnd::Closed(reason) => {
                warn!("Stream Deck connection closed: {}", reason);
                push_log(&shared, format!("Connessione chiusa: {reason}")).await;
                shared.write().await.last_error = Some(reason);
            }
            SessionEnd::Settings => {
                connect_now = shared.read().await.settings.auto_connect;
            }
        }
    }

    info!("Stream Deck bridge service stopped");
}

// ---------------------------------------------------------------------------------------------
// Session handling
// ---------------------------------------------------------------------------------------------

enum SessionEnd {
    Shutdown,
    UserDisconnect,
    Closed(String),
    Settings,
}

#[derive(Debug, Clone)]
enum ButtonKind {
    Profile {
        name: Option<String>,
    },
    Routing {
        route: Option<(InputDevice, OutputDevice)>,
        action: RouteAction,
    },
}

#[derive(Debug, Clone, Copy)]
enum RouteAction {
    On,
    Off,
    Toggle,
}

#[derive(Debug, Clone)]
struct Button {
    kind: ButtonKind,
    last_state: Option<u8>,
}

struct Session {
    shared: Arc<RwLock<StreamDeckState>>,
    buttons: HashMap<String, Button>,
    outgoing: Vec<String>,
}

type Socket =
    tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

impl Session {
    fn new(shared: Arc<RwLock<StreamDeckState>>) -> Self {
        Self {
            shared,
            buttons: HashMap::new(),
            outgoing: vec![],
        }
    }

    async fn run(
        &mut self,
        socket: Socket,
        command_rx: &mut mpsc::Receiver<StreamDeckCommand>,
        usb_tx: &mut DeviceSender,
        mut patch_rx: broadcast::Receiver<PatchEvent>,
        shutdown: &mut Shutdown,
    ) -> SessionEnd {
        let (mut write, mut read) = socket.split();

        // Announce ourselves the same way the official App does.
        self.queue(json!({ "event": "goxlrConnectionEvent", "device": "GoXLR" }));

        // Ask the plugin for its profile list consumers (mirrors the official App behaviour)
        self.queue(json!({
            "action": ACTION_PROFILE,
            "context": "",
            "event": "propertyInspectorDidAppear"
        }));

        let mut refresh_at: Option<Instant> = Some(Instant::now());
        let mut ping = tokio::time::interval(Duration::from_secs(15));

        loop {
            // Flush anything we need to send
            for message in self.outgoing.drain(..) {
                debug!("To Stream Deck: {}", message);
                if let Err(e) = write.send(Message::Text(message.into())).await {
                    return SessionEnd::Closed(e.to_string());
                }
            }

            let refresh_target = refresh_at;
            let refresh_sleep = async move {
                match refresh_target {
                    Some(at) => tokio::time::sleep_until(at).await,
                    None => std::future::pending::<()>().await,
                }
            };

            tokio::select! {
                _ = shutdown.recv() => {
                    let _ = write.send(Message::Close(None)).await;
                    return SessionEnd::Shutdown;
                }
                _ = ping.tick() => {
                    if let Err(e) = write.send(Message::Ping(Vec::new().into())).await {
                        return SessionEnd::Closed(e.to_string());
                    }
                }
                _ = refresh_sleep => {
                    refresh_at = None;
                    if let Err(e) = self.refresh_states(usb_tx, false).await {
                        debug!("Unable to refresh Stream Deck states: {}", e);
                    }
                }
                patch = patch_rx.recv() => {
                    match patch {
                        Ok(patch) => {
                            if patch_is_relevant(&patch) && refresh_at.is_none() {
                                // Debounce: many patches tend to arrive together
                                refresh_at = Some(Instant::now() + Duration::from_millis(120));
                            }
                        }
                        Err(broadcast::error::RecvError::Lagged(_)) => {
                            refresh_at = Some(Instant::now());
                        }
                        Err(broadcast::error::RecvError::Closed) => {}
                    }
                }
                cmd = command_rx.recv() => {
                    match cmd {
                        None => return SessionEnd::Shutdown,
                        Some(StreamDeckCommand::Disconnect(reply)) => {
                            let _ = write.send(Message::Close(None)).await;
                            let _ = reply.send(());
                            return SessionEnd::UserDisconnect;
                        }
                        Some(StreamDeckCommand::Search(reply)) => {
                            // Already connected: re-announce and resync instead of reconnecting
                            let _ = reply.send(SearchResult {
                                found: true,
                                message: String::from("Stream Deck già collegato, stati risincronizzati"),
                            });
                            self.queue(json!({ "event": "goxlrConnectionEvent", "device": "GoXLR" }));
                            let contexts: Vec<String> = self.buttons.keys().cloned().collect();
                            for context in contexts {
                                self.queue(json!({ "event": "getSettings", "context": context }));
                            }
                            refresh_at = Some(Instant::now());
                        }
                        Some(StreamDeckCommand::UpdateSettings(settings, reply)) => {
                            let url_changed = {
                                let state = self.shared.read().await;
                                build_url(&settings) != state.url
                            };
                            apply_settings(&self.shared, settings).await;
                            let _ = reply.send(());
                            if url_changed {
                                let _ = write.send(Message::Close(None)).await;
                                return SessionEnd::Settings;
                            }
                            refresh_at = Some(Instant::now());
                        }
                    }
                }
                message = read.next() => {
                    match message {
                        None => return SessionEnd::Closed(String::from("Il plugin ha chiuso la connessione")),
                        Some(Err(e)) => return SessionEnd::Closed(e.to_string()),
                        Some(Ok(Message::Text(text))) => {
                            debug!("From Stream Deck: {}", text);
                            match serde_json::from_str::<Value>(text.as_str()) {
                                Ok(value) => {
                                    if let Err(e) = self.handle_message(value, usb_tx).await {
                                        warn!("Error handling Stream Deck message: {}", e);
                                        push_log(&self.shared, format!("Errore: {e}")).await;
                                    }
                                }
                                Err(e) => warn!("Invalid JSON from Stream Deck plugin: {}", e),
                            }
                        }
                        Some(Ok(Message::Ping(data))) => {
                            let _ = write.send(Message::Pong(data)).await;
                        }
                        Some(Ok(Message::Close(frame))) => {
                            let reason = frame
                                .map(|f| f.reason.as_str().to_string())
                                .filter(|r| !r.is_empty())
                                .unwrap_or_else(|| String::from("Il plugin ha chiuso la connessione"));
                            return SessionEnd::Closed(reason);
                        }
                        Some(Ok(_)) => {}
                    }
                }
            }
        }
    }

    fn queue(&mut self, value: Value) {
        self.outgoing.push(value.to_string());
    }

    async fn handle_message(&mut self, value: Value, usb_tx: &mut DeviceSender) -> Result<()> {
        let event = value["event"].as_str().unwrap_or_default().to_string();
        let action = value["action"].as_str().unwrap_or_default().to_string();
        let context = value["context"].as_str().unwrap_or_default().to_string();
        let settings = &value["payload"]["settings"];

        match event.as_str() {
            // The plugin lists the buttons currently visible on the Stream Deck
            "goxlrConnectionEvent" => {
                if let Some(list) = value["payload"].as_array() {
                    for entry in list {
                        let action = entry["action"].as_str().unwrap_or_default();
                        let context = entry["context"].as_str().unwrap_or_default();
                        if !context.is_empty() {
                            self.register(action, context, &Value::Null);
                            self.queue(json!({ "event": "getSettings", "context": context }));
                        }
                    }
                    self.update_counts().await;
                    self.refresh_states(usb_tx, true).await?;
                }
            }
            "willAppear" => {
                if !context.is_empty() {
                    self.register(&action, &context, settings);
                    if settings.is_null() {
                        self.queue(json!({ "event": "getSettings", "context": context }));
                    }
                    self.update_counts().await;
                    self.refresh_states(usb_tx, true).await?;
                }
            }
            "willDisappear" => {
                self.buttons.remove(&context);
                self.update_counts().await;
            }
            "didReceiveSettings" => {
                if !context.is_empty() {
                    self.register(&action, &context, settings);
                    if let Some(button) = self.buttons.get_mut(&context) {
                        button.last_state = None;
                    }
                    self.update_counts().await;
                    self.refresh_states(usb_tx, false).await?;
                }
            }
            "propertyInspectorDidAppear" => {
                if action == ACTION_PROFILE || action.is_empty() {
                    let status = get_status(usb_tx).await?;
                    let mut profiles = status.files.profiles.clone();
                    profiles.sort_by_key(|p| p.to_lowercase());
                    self.queue(json!({
                        "action": ACTION_PROFILE,
                        "context": context,
                        "event": "sendToPropertyInspector",
                        "payload": { "Profiles": profiles }
                    }));
                }
            }
            "keyUp" => {
                // Prefer the settings carried by the event, fall back to the cached ones
                if !context.is_empty() && !settings.is_null() {
                    self.register(&action, &context, settings);
                }
                let kind = if !settings.is_null() {
                    parse_kind(&action, settings)
                } else {
                    self.buttons.get(&context).map(|b| b.kind.clone())
                };

                if let Some(kind) = kind {
                    self.execute(kind, usb_tx).await?;
                }

                // The Stream Deck toggles multi-state buttons by itself on press, so always
                // re-send the real state of every button.
                for button in self.buttons.values_mut() {
                    button.last_state = None;
                }
                self.refresh_states(usb_tx, false).await?;
            }
            "keyDown"
            | "sendToPlugin"
            | "applicationDidLaunch"
            | "applicationDidTerminate"
            | "propertyInspectorDidDisappear"
            | "deviceDidConnect"
            | "deviceDidDisconnect"
            | "titleParametersDidChange" => {}
            other => debug!("Unhandled Stream Deck event: {}", other),
        }
        Ok(())
    }

    fn register(&mut self, action: &str, context: &str, settings: &Value) {
        let parsed = if settings.is_null() {
            None
        } else {
            parse_kind(action, settings)
        };

        match (self.buttons.get_mut(context), parsed) {
            (Some(button), Some(kind)) => {
                button.kind = kind;
                button.last_state = None;
            }
            (Some(_), None) => {}
            (None, Some(kind)) => {
                self.buttons.insert(
                    context.to_string(),
                    Button {
                        kind,
                        last_state: None,
                    },
                );
            }
            (None, None) => {
                let kind = match action {
                    ACTION_ROUTING => ButtonKind::Routing {
                        route: None,
                        action: RouteAction::Toggle,
                    },
                    _ => ButtonKind::Profile { name: None },
                };
                self.buttons.insert(
                    context.to_string(),
                    Button {
                        kind,
                        last_state: None,
                    },
                );
            }
        }
    }

    async fn update_counts(&self) {
        let (mut profiles, mut routes) = (0, 0);
        for button in self.buttons.values() {
            match button.kind {
                ButtonKind::Profile { .. } => profiles += 1,
                ButtonKind::Routing { .. } => routes += 1,
            }
        }
        let mut state = self.shared.write().await;
        state.profile_buttons = profiles;
        state.routing_buttons = routes;
    }

    async fn execute(&mut self, kind: ButtonKind, usb_tx: &mut DeviceSender) -> Result<()> {
        let status = get_status(usb_tx).await?;
        let serial = self.select_serial(&status).await?;
        let mixer = status.mixers.get(&serial).context("GoXLR non trovato")?;

        match kind {
            ButtonKind::Profile { name } => {
                let name = name.context("Il tasto non ha un profilo selezionato")?;
                if !status.files.profiles.contains(&name) {
                    bail!("Profilo '{}' non trovato", name);
                }
                if mixer.profile_name != name {
                    run_command(
                        usb_tx,
                        &serial,
                        GoXLRCommand::LoadProfile(name.clone(), true),
                    )
                    .await?;
                    push_log(&self.shared, format!("Profilo caricato: {name}")).await;
                }
            }
            ButtonKind::Routing { route, action } => {
                let (input, output) = route.context("Il tasto non ha un routing configurato")?;
                let current = mixer.router[input][output];
                let target = match action {
                    RouteAction::On => true,
                    RouteAction::Off => false,
                    RouteAction::Toggle => !current,
                };
                if target != current {
                    run_command(
                        usb_tx,
                        &serial,
                        GoXLRCommand::SetRouter(input, output, target),
                    )
                    .await?;
                }
                push_log(
                    &self.shared,
                    format!(
                        "Routing {input} → {output}: {}",
                        if target { "ON" } else { "OFF" }
                    ),
                )
                .await;
            }
        }
        Ok(())
    }

    async fn select_serial(&self, status: &DaemonStatus) -> Result<String> {
        let wanted = self.shared.read().await.settings.serial.clone();
        if let Some(serial) = wanted
            && status.mixers.contains_key(&serial)
        {
            return Ok(serial);
        }
        let mut serials: Vec<&String> = status.mixers.keys().collect();
        serials.sort();
        serials
            .first()
            .map(|s| s.to_string())
            .context("Nessun GoXLR collegato")
    }

    /// Calculates the state of every known button, and sends a setState for those that changed.
    async fn refresh_states(&mut self, usb_tx: &mut DeviceSender, force: bool) -> Result<()> {
        if self.buttons.is_empty() {
            return Ok(());
        }
        let status = get_status(usb_tx).await?;
        let serial = match self.select_serial(&status).await {
            Ok(serial) => serial,
            Err(_) => {
                self.shared.write().await.active_serial = None;
                return Ok(());
            }
        };
        self.shared.write().await.active_serial = Some(serial.clone());
        let mixer = match status.mixers.get(&serial) {
            Some(mixer) => mixer,
            None => return Ok(()),
        };

        let mut messages = vec![];
        for (context, button) in self.buttons.iter_mut() {
            let (action, state) = match &button.kind {
                ButtonKind::Profile { name } => {
                    let active = name.as_deref() == Some(mixer.profile_name.as_str());
                    (ACTION_PROFILE, active)
                }
                ButtonKind::Routing { route, .. } => {
                    let active = route.map(|(i, o)| mixer.router[i][o]).unwrap_or(false);
                    (ACTION_ROUTING, active)
                }
            };
            let state = if state { STATE_ACTIVE } else { STATE_INACTIVE };
            if force || button.last_state != Some(state) {
                button.last_state = Some(state);
                messages.push(json!({
                    "action": action,
                    "context": context,
                    "event": "setState",
                    "payload": { "state": state }
                }));
            }
        }
        for message in messages {
            self.queue(message);
        }
        Ok(())
    }
}

fn patch_is_relevant(patch: &PatchEvent) -> bool {
    patch.data.0.iter().any(|op| {
        let path = serde_json::to_value(op)
            .ok()
            .and_then(|v| v["path"].as_str().map(String::from))
            .unwrap_or_default();
        path.contains("/profile_name")
            || path.contains("/router")
            || path.starts_with("/files/profiles")
            || (path.starts_with("/mixers/") && path.matches('/').count() <= 2)
    })
}

// ---------------------------------------------------------------------------------------------
// Parsing of the official plugin settings
// ---------------------------------------------------------------------------------------------

fn parse_kind(action: &str, settings: &Value) -> Option<ButtonKind> {
    if action == ACTION_PROFILE || settings.get("SelectedProfile").is_some() {
        let name = settings["SelectedProfile"]
            .as_str()
            .filter(|s| !s.is_empty() && *s != "0")
            .map(|s| s.to_string());
        return Some(ButtonKind::Profile { name });
    }

    if action == ACTION_ROUTING || settings.get("RoutingInput").is_some() {
        let input = settings["RoutingInput"].as_str().and_then(parse_input);
        let output = settings["RoutingOutput"].as_str().and_then(parse_output);
        let action = settings["RoutingAction"]
            .as_str()
            .map(parse_route_action)
            .unwrap_or(RouteAction::Toggle);
        let route = match (input, output) {
            (Some(i), Some(o)) => Some((i, o)),
            _ => None,
        };
        return Some(ButtonKind::Routing { route, action });
    }
    None
}

fn normalise(value: &str) -> String {
    value
        .chars()
        .filter(|c| c.is_alphanumeric())
        .collect::<String>()
        .to_lowercase()
}

fn parse_input(value: &str) -> Option<InputDevice> {
    match normalise(value).as_str() {
        "mic" | "microphone" => Some(InputDevice::Microphone),
        "chat" => Some(InputDevice::Chat),
        "music" => Some(InputDevice::Music),
        "game" => Some(InputDevice::Game),
        "console" => Some(InputDevice::Console),
        "linein" => Some(InputDevice::LineIn),
        "system" => Some(InputDevice::System),
        "samples" | "sample" | "sampler" => Some(InputDevice::Samples),
        _ => None,
    }
}

fn parse_output(value: &str) -> Option<OutputDevice> {
    match normalise(value).as_str() {
        "headphones" => Some(OutputDevice::Headphones),
        "broadcastmix" | "stream" | "streammix" => Some(OutputDevice::BroadcastMix),
        "lineout" => Some(OutputDevice::LineOut),
        "chatmic" => Some(OutputDevice::ChatMic),
        "sampler" => Some(OutputDevice::Sampler),
        "streammix2" => Some(OutputDevice::StreamMix2),
        _ => None,
    }
}

fn parse_route_action(value: &str) -> RouteAction {
    match normalise(value).as_str() {
        "turnon" | "on" => RouteAction::On,
        "turnoff" | "off" => RouteAction::Off,
        _ => RouteAction::Toggle,
    }
}

// ---------------------------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------------------------

async fn get_status(usb_tx: &mut DeviceSender) -> Result<DaemonStatus> {
    match handle_packet(DaemonRequest::GetStatus, usb_tx).await? {
        DaemonResponse::Status(status) => Ok(status),
        other => bail!("Unexpected response: {:?}", other),
    }
}

async fn run_command(usb_tx: &mut DeviceSender, serial: &str, command: GoXLRCommand) -> Result<()> {
    match handle_packet(DaemonRequest::Command(serial.to_string(), command), usb_tx).await? {
        DaemonResponse::Error(e) => bail!(e),
        _ => Ok(()),
    }
}

async fn fail_attempt(
    shared: &Arc<RwLock<StreamDeckState>>,
    pending: &mut Option<oneshot::Sender<SearchResult>>,
    message: String,
    manual: bool,
) {
    debug!("Stream Deck connection attempt failed: {}", message);
    {
        let mut state = shared.write().await;
        state.last_error = Some(message.clone());
        state.status = if state.settings.auto_connect {
            ConnectionStatus::Searching
        } else {
            ConnectionStatus::Disabled
        };
    }
    if manual {
        push_log(shared, message.clone()).await;
    }
    if let Some(reply) = pending.take() {
        let _ = reply.send(SearchResult {
            found: false,
            message: format!(
                "{message}. Controlla che il software Stream Deck sia aperto e che il plugin GoXLR sia installato."
            ),
        });
    }
}

async fn apply_settings(shared: &Arc<RwLock<StreamDeckState>>, mut settings: StreamDeckSettings) {
    settings.host = settings.host.trim().to_string();
    if settings.host.is_empty() {
        settings.host = DEFAULT_HOST.to_string();
    }
    if settings.port == 0 {
        settings.port = DEFAULT_PORT;
    }
    settings.serial = settings.serial.filter(|s| !s.trim().is_empty());

    let mut state = shared.write().await;
    state.url = build_url(&settings);
    if state.status != ConnectionStatus::Connected {
        state.status = if settings.auto_connect {
            ConnectionStatus::Searching
        } else {
            ConnectionStatus::Disabled
        };
    }
    save_settings(&settings);
    state.settings = settings;
}

async fn push_log(shared: &Arc<RwLock<StreamDeckState>>, line: String) {
    info!("[Stream Deck] {}", line);
    let mut state = shared.write().await;
    state
        .log
        .push_front(format!("{} {}", Local::now().format("%H:%M:%S"), line));
    state.log.truncate(MAX_LOG_LINES);
}

fn build_url(settings: &StreamDeckSettings) -> String {
    format!("ws://{}:{}/?GOXLRApp", settings.host, settings.port)
}

fn settings_path() -> Option<PathBuf> {
    ProjectDirs::from("org", "GoXLR-on-Linux", "GoXLR-Utility")
        .map(|dirs| dirs.config_dir().join("streamdeck.json"))
}

fn load_settings() -> StreamDeckSettings {
    settings_path()
        .and_then(|path| std::fs::read_to_string(path).ok())
        .and_then(|text| serde_json::from_str(&text).ok())
        .unwrap_or_default()
}

fn save_settings(settings: &StreamDeckSettings) {
    if let Some(path) = settings_path() {
        if let Some(parent) = path.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        match serde_json::to_string_pretty(settings) {
            Ok(text) => {
                if let Err(e) = std::fs::write(&path, text) {
                    warn!("Unable to save Stream Deck settings: {}", e);
                }
            }
            Err(e) => warn!("Unable to serialise Stream Deck settings: {}", e),
        }
    }
}
