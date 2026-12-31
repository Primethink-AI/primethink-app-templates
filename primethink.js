// PrimeThink JavaScript Library
// This library provides utilities for interacting with the PrimeThink API from live app pages

(function() {
  'use strict';

  // Initialize the pt object
  window.pt = {
    chatId: null,
    csrfToken: null,
    scopedToken: null,
    basePath: '', // Base path for all API calls (e.g., '/proxy' or 'https://api.example.com')
    _socket: null, // Socket.IO client instance (auto-managed)
    socketEventListeners: [],
    messageReceivedListeners: {}, // Map of task_id -> array of callbacks
    documentChangedListeners: [], // Array of {callback, options, unsubscribe} for document change events
    documentReadyListeners: {}, // Map of document_id -> array of {callback, unsubscribe} for waiting on specific documents
    entityChangedListeners: [], // Array of {callback, options, unsubscribe} for entity change events

    // --- Token refresh state (see the TOKEN REFRESH section below) ---
    _initGeneration: 0,      // bumped by init(); stale async work is discarded
    _tokenGeneration: 0,     // bumped whenever the token pair changes
    _tokensMintedAt: null,   // when the pair this page holds was issued
    _refreshInFlight: null,  // the single in-flight refresh promise
    _refreshFailures: 0,     // consecutive failed refreshes, to stop trying
    _socketRefreshes: 0,     // refreshes spent on the current socket outage
    _hostOrigin: null,       // the embedder we may accept tokens from
    _hostAnnounced: false,   // whether it identified itself via setHostOrigin()
    _hostTokenListener: null,
    _pendingHostRequest: null,
    _lastRefreshAttempt: 0,
    _refreshBlockedUntil: 0,
    _socketRetryAttempt: 0,
    _socketRetryTimer: null,
    _visibilityHooked: false,
    _proactiveTimer: null,

    /**
     * Initialize the library with chat UUID, CSRF token, and scoped token
     * @param {string} chatId - The chat UUID
     * @param {string} csrfToken - The CSRF token
     * @param {string} scopedToken - The scoped authentication token
     */
    init: function(chatId, csrfToken, scopedToken) {
      this.chatId = chatId;
      this.csrfToken = csrfToken;
      this.scopedToken = scopedToken;
      console.log('PrimeThink library initialized:', {
        chatId: chatId,
        hasCsrfToken: !!csrfToken,
        hasScopedToken: !!scopedToken,
        csrfTokenLength: csrfToken?.length,
        scopedTokenLength: scopedToken?.length
      });

      // The pair was minted by the request that served this page, so "now" is
      // its issue time to within the page load. Used to rotate before the 24h
      // TTL rather than waiting to be refused.
      // A second init() means a different chat, or a different user in the same
      // chat. Anything already in flight belongs to the previous one: a mint
      // resolving afterwards would otherwise install the OLD chat's credentials
      // on the NEW one, and every REST call would then fail authentication.
      this._initGeneration += 1;
      this._tokenGeneration += 1;
      this._refreshInFlight = null;
      this._pendingHostRequest = null;
      this._lastRefreshAttempt = 0;
      this._socketRefreshes = 0;
      this._socketRetryAttempt = 0;
      if (this._socketRetryTimer) {
        clearTimeout(this._socketRetryTimer);
        this._socketRetryTimer = null;
      }

      this._tokensMintedAt = Date.now();
      this._refreshFailures = 0;
      this._hostOrigin = this._detectHostOrigin();
      this._listenForHostTokens();
      this._scheduleProactiveRefresh();

      // Auto-connect to Socket.IO if the client library is available
      // (i.e. when running as a standalone live page, not inside Flutter)
      this._connectSocket();
    },

    /**
     * Connect to Socket.IO using the scoped token for authentication.
     * Called automatically by init() when the Socket.IO client library (io) is available.
     * When running inside the Flutter wrapper, the wrapper manages the connection
     * and forwards events via receiveSocketEvent() instead.
     * @private
     */
    _connectSocket: function() {
      if (typeof io === 'undefined') {
        console.log('PrimeThink: Socket.IO client not available, waiting for Flutter wrapper events');
        return;
      }
      // When running inside Flutter's about:srcdoc iframe, the page origin is
      // "about:" which causes io() to resolve to http://about/socket.io/ (mixed
      // content error). The Flutter wrapper manages its own Socket.IO connection
      // and forwards events via receiveSocketEvent(), so skip auto-connect.
      if (window.location.protocol === 'about:') {
        console.log('PrimeThink: Running inside iframe (about:srcdoc), skipping Socket.IO auto-connect');
        return;
      }
      if (this._socket) {
        return; // already connected
      }

      var self = this;

      var socketEvents = [
        'message', 'stream_partial_token', 'stream_reasoning_token',
        'stream_completed', 'stream_cancelled', 'stream_error',
        'chat', 'chat_field_changed',
        'subchats', 'notification', 'unread_messages',
        'document_change', 'chat_db_updated', 'collection_db_updated', 'reaction'
      ];

      // WebSocket only — never HTTP long-polling.
      //
      // The API runs multiple replicas and engine.io keeps its transport
      // sessions in a per-process dict (engineio/async_server.py: `self.sockets`).
      // The AsyncRedisManager shares *emits* across pods, not sessions, so a
      // polling request whose sid was minted on another pod is answered with
      // 400 "Invalid session <sid>". Without sticky routing that breaks roughly
      // half of all polls. A websocket is a single connection pinned to one pod
      // for its lifetime, so it sidesteps the problem entirely; if that pod goes
      // away the client reconnects and re-joins below. This matches what the
      // Flutter client has always done (socket_io.service.dart).
      var socketOpts = {
        // A callback, not a fixed object: socket.io re-reads it on every
        // connection attempt, so a refreshed token reaches the next handshake
        // without anyone reaching into socket.auth. Without this the page
        // reconnects for ever with the credential it was born with.
        auth: function(cb) { cb({ token: self.scopedToken }); },
        transports: ['websocket']
      };
      // When basePath is set (e.g. '/proxy'), use it as Socket.IO path prefix
      // so socket traffic routes through the same proxy as REST calls
      if (this.basePath) {
        var base = this.basePath.replace(/\/+$/, '');
        socketOpts.path = base + '/socket.io';
      }
      this._socket = io(socketOpts);

      this._socket.on('connect', function() {
        console.log('PrimeThink: Socket.IO connected');
        // Only a working connection clears the budget. Clearing it on a
        // successful *mint* instead is how a token the server keeps refusing
        // would rotate for ever.
        self._socketRefreshes = 0;
        self._socketRetryAttempt = 0;
        self._socket.emit('join', { chatUuid: self.chatId });
      });

      this._socket.on('disconnect', function(reason) {
        console.log('PrimeThink: Socket.IO disconnected:', reason);
      });

      this._socket.on('connect_error', function(err) {
        console.error('PrimeThink: Socket.IO connection error:', err.message);
        self._handleSocketRefusal(err);
      });

      // Forward all server events through receiveSocketEvent
      socketEvents.forEach(function(eventName) {
        self._socket.on(eventName, function(data) {
          self.receiveSocketEvent(eventName, data);
        });
      });
    },

    /**
     * Decide what a refused handshake deserves.
     *
     * socket.io-client does not retry a server-side refusal: it calls destroy()
     * before emitting connect_error, so the socket is dead for good after one
     * rejection unless we reconnect by hand.
     *
     * The decision is made on the server's own code, never on socket.active.
     * active is !!this.subs and is cleared on EVERY refusal, so an unreachable
     * Redis (reported as server_error) looks exactly like an expired token;
     * refreshing on it would have every live app in the fleet minting at once
     * during an incident.
     * @private
     */
    _handleSocketRefusal: function(err) {
      var self = this;
      if (this._socket && this._socket.active) return; // transport blip: the manager retries

      var code = (err && err.data && typeof err.data.code === 'string') ? err.data.code : null;
      var refreshable = code === 'scoped_token_invalid' || code === 'jwt_expired' || code === 'jwt_invalid';

      if (refreshable && this._socketRefreshes < this._MAX_SOCKET_REFRESHES) {
        this._refreshTokens().then(function(ok) {
          // null means declined (cooldown or backoff pause), not attempted. The
          // budget is for "a new token did not help"; spending it on a refresh
          // that never ran leaves the socket retrying with the dead token and
          // no attempts left.
          // Only an actual replacement spends the budget. null is "declined"
          // and false is "the mint failed" — a 429 or 503 is not evidence that
          // a new token would be refused, and charging it left the socket
          // reconnecting with the dead one and no attempts left.
          if (ok !== true) {
            self._scheduleSocketRetry();
            return;
          }
          self._socketRefreshes += 1;
          if (self._socket) self._socket.connect();
        });
        return;
      }
      // An unknown code (including an API older than the codes, which sends no
      // data at all) backs off rather than rotating.
      this._scheduleSocketRetry();
    },

    /** Backoff ladder for a refusal a new token cannot fix. @private */
    _SOCKET_RETRY_DELAYS_MS: [5000, 5000, 10000, 30000, 60000, 300000],

    /**
     * Reconnect later, holding at the longest delay rather than ever stopping.
     *
     * Stopping would be this file's own bug on a timer: socket.io will not
     * reconnect a refused socket by itself, so once we stop, nothing else ever
     * calls connect() and realtime is dead until the page reloads. A Redis
     * incident outlasting the ladder would do that to every live app at once.
     *
     * The delay is jittered so a fleet coming out of an incident does not
     * reconnect in lockstep.
     * @private
     */
    _scheduleSocketRetry: function() {
      var self = this;
      var attempt = this._socketRetryAttempt || 0;
      var delays = this._SOCKET_RETRY_DELAYS_MS;
      var base = delays[Math.min(attempt, delays.length - 1)];
      this._socketRetryAttempt = attempt + 1;
      if (this._socketRetryTimer) clearTimeout(this._socketRetryTimer);
      this._socketRetryTimer = setTimeout(function() {
        self._socketRetryTimer = null;
        if (self._socket) self._socket.connect();
      }, Math.round(base * (0.5 + Math.random())));
    },

    /**
     * Set the base path for all API calls.
     * This shouldn't be normally used.
     * Use this for debug or when the API is hosted on a different domain or behind a proxy.
     * @param {string} path - The base path (e.g., '/proxy', 'https://api.example.com', or '')
     *
     * @example
     * // Use a proxy path
     * pt.setBasePath('/proxy');
     * // API calls will go to /proxy/api/v1/live/...
     *
     * @example
     * // Use a different domain
     * pt.setBasePath('https://api.primethink.com');
     * // API calls will go to https://api.primethink.com/api/v1/live/...
     *
     * @example
     * // Reset to default (same origin)
     * pt.setBasePath('');
     */
    setBasePath: function(path) {
      // Remove trailing slash if present
      this.basePath = path ? path.replace(/\/$/, '') : '';
      console.log('PrimeThink base path set to:', this.basePath || '(default)');
    },

    /**
     * Get the full URL for an API endpoint
     * @private
     * @param {string} endpoint - The API endpoint path (e.g., '/api/v1/live/123/action')
     * @returns {string} The full URL with base path prepended
     */
    _getUrl: function(endpoint) {
      return this.basePath + endpoint;
    },

    /**
     * URL for displaying or downloading a stored document.
     *
     * Every image-bearing Live App needs this, and until now every one of them
     * reached into `pt._getUrl('/api/v1/documents/uuid/<uuid>/download/stream')`
     * — a private method, in apps that the skill tells never to hardcode API
     * paths. This is the same URL, supported.
     *
     * Use it directly as an `<img src>` or `<a href>`.
     *
     * Download URLs are **signed and expiring** now (ISO-019). The signing key
     * is server-side, so this cannot build the final URL itself — and it could
     * not fetch one either, because it has to return a string synchronously for
     * a template to use. So it returns a chat-scoped endpoint that mints the
     * signature and redirects to it. The browser follows the redirect for you.
     *
     * That endpoint lives under `/api/v1/live/<chatId>/`, which is where the
     * live app's HttpOnly cookies are scoped, so a browser subresource request
     * authenticates it with no help from this code.
     *
     * The uuid is no longer a bearer capability: the endpoint checks that this
     * chat can see the document (its own files, its workspace's, an attached
     * collection's) and that you are in the chat. The URL it redirects to
     * expires, so treat one you have captured as perishable rather than secret.
     *
     * Get the uuid from a file upload's response:
     *   const { uuid } = result.attachments[0].document;
     *
     * @param {string} documentUuid - The document's uuid (NOT its integer id).
     * @returns {string} URL that redirects to a signed download.
     */
    documentUrl: function(documentUuid) {
      if (!documentUuid || typeof documentUuid !== 'string') {
        throw new Error('documentUrl(documentUuid): documentUuid must be a non-empty string');
      }
      var encoded = encodeURIComponent(documentUuid);
      if (!this.chatId) {
        // pt.init was never called, so there is no chat to scope the signature
        // to and no cookie to authenticate with. The global route still serves
        // a caller that can sign or send a header; it will refuse this.
        console.warn(
          'pt.documentUrl(): pt.chatId is not set, so no signed URL can be ' +
          'minted. Falling back to the unsigned /api/v1/documents URL, which ' +
          'the server refuses - call pt.init() first.'
        );
        return this._getUrl('/api/v1/documents/uuid/' + encoded + '/download/stream');
      }
      return this._getUrl(
        '/api/v1/live/' + encodeURIComponent(this.chatId) +
        '/documents/uuid/' + encoded + '/signed-url'
      );
    },

    // ============================================================================
    // TOKEN REFRESH
    // ============================================================================
    //
    // A live page is handed a CSRF token and a scoped token, minted together by
    // the request that served it and sharing one 24h TTL. Nothing here refreshed
    // them, so an app open longer than a day — a kiosk, a wall dashboard, the
    // app-runner in single-app mode — lost everything at once:
    //
    //   * the Socket.IO handshake is refused on the next reconnect, and
    //     socket.io-client does NOT retry a server-side refusal (it calls
    //     destroy() before emitting connect_error), so realtime dies silently
    //     and for good;
    //   * every pt.* REST call starts failing the CSRF/scoped check;
    //   * app/ folder assets fail too, on cookies this code cannot even see.
    //
    // The page cannot mint its own replacement: the expired pair is all it
    // holds. So a replacement has to be authorised by a durable credential,
    // which lives in one of two places depending on how the app was loaded.

    /** Minimum gap between refreshes, so a failing server cannot be hammered. */
    _REFRESH_COOLDOWN_MS: 10000,

    /**
     * How long to wait for the host to answer a token request. It sits in the
     * critical path of the REST call that triggered the refresh, but only for a
     * host that has opted in (setHostOrigin, or a native bridge) and so is
     * expected to answer — and answering means a network round-trip to mint.
     * 1.5s timed out on a slow mobile link before the mint came back, which
     * turned every refresh into a failure the host had already paid for.
     */
    _HOST_TOKEN_TIMEOUT_MS: 5000,

    /**
     * Name of the JavaScript channel a native webview host (the Flutter mobile
     * app) registers. Such a page is the top-level document — there is no
     * parent to postMessage — so the request goes through the channel instead,
     * and the host answers by posting the usual pt-token reply to this window.
     */
    _NATIVE_HOST_BRIDGE: 'PrimethinkLiveAppHost',

    /**
     * Consecutive failures after which refreshing pauses. Deliberately a pause
     * and not a stop: a counter that never decays is a permanent wedge, and the
     * host being unreachable for half a minute around the 24h mark would leave
     * the page as dead as it was before this code existed.
     */
    _MAX_REFRESH_FAILURES: 3,

    /** How long that pause lasts before another attempt is allowed. */
    _REFRESH_BACKOFF_MS: 60000,

    /** Deadline for a mint request, so one that hangs cannot wedge the rest. */
    _MINT_TIMEOUT_MS: 10000,

    /** Refreshes allowed per socket outage, before backing off instead. */
    _MAX_SOCKET_REFRESHES: 2,

    /** Rotate this long after minting — comfortably inside the server's 24h. */
    _PROACTIVE_REFRESH_MS: 23 * 60 * 60 * 1000,

    /** Retry interval after a failed proactive rotation. */
    _PROACTIVE_RETRY_MS: 5 * 60 * 1000,

    /**
     * The origin of the page embedding us, if any, captured once at init.
     *
     * Only this origin may hand us tokens. Without the check, any frame that
     * can reach ours could post its own scoped token and we would adopt it —
     * session fixation, where the app then reads and writes as the attacker's
     * user.
     * @private
     */
    _detectHostOrigin: function() {
      if (window.parent === window) return null; // not embedded
      // ancestorOrigins is the browser's own answer and survives a referrer
      // policy that strips the referrer; not available everywhere, hence the
      // fallback below.
      try {
        var ancestors = window.location.ancestorOrigins;
        if (ancestors && ancestors.length) {
          var immediate = ancestors[0];
          if (immediate && immediate !== 'null') return immediate;
        }
      } catch (e) { /* not supported: fall through */ }
      try {
        if (document.referrer) return new URL(document.referrer).origin;
      } catch (e) { /* malformed referrer: fall through */ }
      // A blob: document inherits its *creator's* origin and carries no
      // referrer, so there is nothing to infer. Leaving this null means the
      // host must announce itself with setHostOrigin() before it can deliver.
      return null;
    },

    /**
     * Declare which origin may supply replacement tokens.
     * Call before pt.init() when the embedder is on an origin this page cannot
     * infer (a blob: document has no referrer).
     * @param {string} origin - e.g. 'https://apps.example.com'
     */
    setHostOrigin: function(origin) {
      try {
        this._hostOrigin = new URL(origin).origin;
        this._hostAnnounced = true;
      } catch (e) {
        console.error('PrimeThink: ignoring malformed host origin', origin);
      }
    },

    /**
     * Accept token deliveries from the embedder.
     *
     * Deliberately strict, and only ever while a request of ours is
     * outstanding: the reply must come from our own parent, carry the exact
     * request id we generated, and — when we know the host origin — come from
     * it. An unsolicited "here are some tokens" message is ignored.
     * @private
     */
    _listenForHostTokens: function() {
      if (this._hostTokenListener) return;
      var self = this;
      this._hostTokenListener = function(event) {
        var data = event && event.data;
        if (!data || data.source !== 'primethink-live-app-host' || data.type !== 'pt-token') return;
        var pending = self._pendingHostRequest;
        if (!pending || data.requestId !== pending.requestId) return;
        if (event.source !== window.parent) return;
        if (self._hostOrigin && event.origin !== self._hostOrigin) {
          console.warn('PrimeThink: ignoring tokens from unexpected origin', event.origin);
          return;
        }
        pending.resolve(data);
      };
      window.addEventListener('message', this._hostTokenListener);
    },

    /**
     * The native host's channel, when this page is a top-level webview whose
     * host registered one. Only ever at the top level: an embedded page talks
     * to its embedder by postMessage, and a frame inside the app must not be
     * able to route around that.
     * @private
     */
    _nativeHostBridge: function() {
      if (window.parent !== window) return null;
      var bridge = null;
      try {
        bridge = window[this._NATIVE_HOST_BRIDGE];
      } catch (e) { /* inaccessible: no bridge */ }
      return (bridge && typeof bridge.postMessage === 'function') ? bridge : null;
    },

    /**
     * Ask the host for a fresh pair.
     *
     * Embedded: postMessage to the parent. Top-level native webview: the host's
     * JavaScript channel. Either way the reply arrives as a 'message' event on
     * this window and goes through the same checks in _listenForHostTokens —
     * for the native host it is posted to this window by the host itself, so
     * event.source is this window, which at the top level is window.parent.
     *
     * The request carries no credential, so it is safe to broadcast when the
     * host origin is unknown; the reply is what is guarded, above.
     * @private
     * @returns {Promise<object|null>}
     */
    _requestTokensFromHost: function(timeoutMs) {
      var bridge = this._nativeHostBridge();
      if (!bridge) {
        if (window.parent === window) return Promise.resolve(null);
        // Only ask an embedder that has identified itself. Without this the
        // hop costs its full timeout on every refresh in a deployment whose
        // host does not implement the protocol — and that timeout sits in the
        // critical path of a REST call, so a failing 403 would take seconds
        // longer to come back than it did before any of this existed.
        // _hostAnnounced, not _hostOrigin: detecting who the parent IS says
        // nothing about whether it speaks this protocol. Inferring opt-in from
        // a referrer makes every ordinary iframe pay the timeout on a refresh.
        // A native bridge needs no announcement: only the host can register it.
        if (!this._hostAnnounced) return Promise.resolve(null);
      }
      var self = this;
      var requestId = (window.crypto && window.crypto.randomUUID)
        ? window.crypto.randomUUID()
        : String(Date.now()) + ':' + String(Math.random());

      return new Promise(function(resolve) {
        var done = false;
        var finish = function(value) {
          if (done) return;
          done = true;
          self._pendingHostRequest = null;
          resolve(value);
        };
        self._pendingHostRequest = { requestId: requestId, resolve: finish };
        // A host that never answers must not wedge the whole refresh path.
        setTimeout(function() { finish(null); }, timeoutMs || self._HOST_TOKEN_TIMEOUT_MS);
        var request = {
          source: 'primethink-live-app',
          type: 'pt-token-request',
          requestId: requestId,
          chatId: self.chatId
        };
        try {
          if (bridge) {
            // Channels carry strings only.
            bridge.postMessage(JSON.stringify(request));
          } else {
            window.parent.postMessage(request, self._hostOrigin || '*');
          }
        } catch (e) {
          finish(null);
        }
      });
    },

    /**
     * Mint a pair directly, using the api key this page was opened with.
     *
     * The app-runner's `direct` strategy navigates the iframe to
     * {API}/api/v1/live/{chat}?api_key=..., so the credential is sitting in our
     * own URL and no host round-trip is needed. Sent as a header rather than
     * repeated in the query, so it stays out of access logs.
     * @private
     * @returns {Promise<object|null>}
     */
    _mintTokensWithApiKey: function() {
      var apiKey = null;
      var shareToken = null;
      try {
        var query = new URLSearchParams(window.location.search);
        apiKey = query.get('api_key');
        // A share visitor's page: the share session cookie is the credential,
        // and the link it belongs to rides along (see visitor_auth.py).
        shareToken = query.get('share');
      } catch (e) { /* opaque location: no key available */ }
      if (!apiKey && !shareToken) return Promise.resolve(null);

      var self = this;
      // Bounded: a request that never settles would hold _refreshInFlight for
      // ever, blocking REST recovery, the host fallback and every later
      // rotation. AbortController where available, a timeout race otherwise.
      var controller = (typeof AbortController !== 'undefined') ? new AbortController() : null;
      var timer = setTimeout(function() {
        if (controller) controller.abort();
      }, this._MINT_TIMEOUT_MS);

      var mintPath = '/api/v1/live/' + this.chatId + '/socket-token' +
        (apiKey ? '' : '?share=' + encodeURIComponent(shareToken));
      var request = fetch(this._getUrl(mintPath), {
        method: 'POST',
        headers: apiKey ? { 'Authorization': 'Token ' + apiKey } : {},
        credentials: 'include',
        signal: controller ? controller.signal : undefined
      }).then(function(response) {
        // 429 and 503 carry Retry-After; honour it rather than retrying into a
        // limiter that has already said no.
        if (response.status === 429 || response.status === 503) {
          var after = parseInt(response.headers && response.headers.get('Retry-After'), 10);
          if (!isNaN(after) && after > 0) self._refreshBlockedUntil = Date.now() + (after * 1000);
          return null;
        }
        if (!response.ok) return null;
        return response.json();
      }).catch(function() { return null; });

      var deadline = new Promise(function(resolve) {
        setTimeout(function() { resolve(null); }, self._MINT_TIMEOUT_MS);
      });

      return Promise.race([request, deadline]).then(function(pair) {
        clearTimeout(timer);
        return pair;
      });
    },

    /**
     * Obtain a fresh token pair and adopt it.
     *
     * One refresh at a time — a socket rejection and a REST 403 routinely land
     * together, and two mints racing would leave the later response overwriting
     * the earlier one's cookies. Returns the same promise to every caller.
     * @private
     * @returns {Promise<boolean|null>} true when replaced, false when the attempt
     *   failed, null when it was declined without being attempted (cooldown or
     *   post-failure pause). Callers with budgets of their own must not spend
     *   one on null.
     */
    _refreshTokens: function() {
      if (this._refreshInFlight) return this._refreshInFlight;

      var now = Date.now();
      var sinceLast = this._lastRefreshAttempt ? (now - this._lastRefreshAttempt) : Infinity;
      // Paused after repeated failures, but the pause expires: the host may
      // simply have been mid-deploy. Returning null (not false) tells the caller
      // this was declined rather than attempted, so it does not spend a budget
      // of its own on it.
      var paused = this._refreshFailures >= this._MAX_REFRESH_FAILURES
        && sinceLast < this._REFRESH_BACKOFF_MS;
      // The server asked us to wait (429/503 Retry-After); waiting is the point.
      if (this._refreshBlockedUntil && now < this._refreshBlockedUntil) return Promise.resolve(null);
      if (paused || sinceLast < this._REFRESH_COOLDOWN_MS) return Promise.resolve(null);
      if (this._refreshFailures >= this._MAX_REFRESH_FAILURES) {
        this._refreshFailures = 0; // the pause elapsed; let it try again
      }
      this._lastRefreshAttempt = now;

      var self = this;
      var generation = this._initGeneration;
      // Own api key first: it needs no host, no round-trip and no postMessage.
      var promise = this._mintTokensWithApiKey()
        .then(function(pair) { return pair || self._requestTokensFromHost(); })
        .then(function(pair) {
          if (generation !== self._initGeneration) {
            // init() ran again while this was in flight: these credentials
            // belong to a chat/user this page is no longer showing.
            return false;
          }
          if (!pair || !pair.csrf_token || !pair.scoped_token) {
            self._refreshFailures += 1;
            console.warn('PrimeThink: could not refresh live app tokens');
            // Re-arm soon: the 23h timer is otherwise armed only on success, so
            // one transient failure would remove proactive cover entirely and
            // leave the 24h cliff to the reactive path.
            self._scheduleProactiveRefresh(self._PROACTIVE_RETRY_MS);
            return false;
          }
          self.csrfToken = pair.csrf_token;
          self.scopedToken = pair.scoped_token;
          self._tokenGeneration += 1;
          self._tokensMintedAt = Date.now();
          self._refreshFailures = 0;
          self._scheduleProactiveRefresh();
          console.log('PrimeThink: live app tokens refreshed');
          return true;
        })
        .catch(function(error) {
          self._refreshFailures += 1;
          console.warn('PrimeThink: token refresh failed', error);
          self._scheduleProactiveRefresh(self._PROACTIVE_RETRY_MS);
          return false;
        })
        .then(function(ok) {
          // Only if this promise still owns the slot. A mint left over from
          // before an init() settles late, and clearing unconditionally would
          // free the *current* refresh's slot — the next caller would then see
          // nothing in flight, hit the cooldown and be told "declined" while a
          // valid pair was seconds away.
          if (self._refreshInFlight === promise) self._refreshInFlight = null;
          return ok;
        });

      this._refreshInFlight = promise;
      return promise;
    },

    /**
     * Rotate before the server refuses us, rather than after.
     *
     * The reactive path cannot cover everything: a socket that never drops is
     * never re-authenticated, so an always-connected kiosk would keep realtime
     * while its REST calls quietly started failing. Timers are throttled in
     * background tabs, hence the visibilitychange check for an overdue pair.
     * @private
     */
    _scheduleProactiveRefresh: function(delayMs) {
      var self = this;
      if (this._proactiveTimer) clearTimeout(this._proactiveTimer);
      this._proactiveTimer = setTimeout(function() {
        self._proactiveTimer = null;
        self._refreshTokens();
      }, delayMs || this._PROACTIVE_REFRESH_MS);

      if (!this._visibilityHooked) {
        this._visibilityHooked = true;
        document.addEventListener('visibilitychange', function() {
          if (document.visibilityState !== 'visible') return;
          if (!self._tokensMintedAt) return;
          if ((Date.now() - self._tokensMintedAt) >= self._PROACTIVE_REFRESH_MS) {
            self._refreshTokens();
          }
        });
      }
    },

    /**
     * fetch() with the live app tokens attached, retried once after a refresh
     * if the server says the pair has expired.
     *
     * Only the two "invalid or expired" details trigger a refresh: a 403 for a
     * chat you cannot reach, or a missing header, is not fixed by new tokens
     * and must not spend the budget.
     * @private
     */
    _liveFetch: function(url, init) {
      var self = this;
      var sentWithGeneration = this._tokenGeneration;
      var send = function() {
        sentWithGeneration = self._tokenGeneration;
        // Normalised through Headers rather than Object.assign: spreading a
        // Headers instance copies nothing, which would silently drop both the
        // caller's Content-Type and, on the next refactor, the auth headers.
        var headers = new Headers((init && init.headers) || undefined);
        headers.set('X-CSRF-Token', self.csrfToken);
        headers.set('X-Scoped-Token', self.scopedToken);
        return fetch(url, Object.assign({}, init, { headers: headers }));
      };

      return send().then(function(response) {
        if (response.status !== 403) return response;
        return self._isExpiredTokenResponse(response).then(function(expired) {
          if (!expired) return response;
          // Someone else already rotated while this request was in flight — a
          // socket refusal and a REST 403 arrive together at the 24h mark. Just
          // replay with what we now hold; asking for another mint would be
          // declined by the cooldown and the caller would get its stale 403
          // back even though valid tokens were sitting right there.
          if (self._tokenGeneration !== sentWithGeneration) return send();
          return self._refreshTokens().then(function(refreshed) {
            return refreshed === true ? send() : response;
          });
        });
      });
    },

    /**
     * Whether a 403 is the server telling us the token pair is dead.
     * Reads a clone so the caller still gets an unread body.
     * @private
     */
    _isExpiredTokenResponse: function(response) {
      return response.clone().json().then(function(body) {
        var detail = body && body.detail;
        if (typeof detail !== 'string') return false;
        return detail === 'Invalid or expired CSRF token'
          || detail === 'Invalid or expired scoped token';
      }).catch(function() { return false; });
    },

    // ============================================================================
    // SOCKET.IO EVENT HANDLING
    // ============================================================================

    /**
     * Receive a socket event from the Flutter wrapper
     *
     * This method is called BY the Flutter wrapper to inject socket.io events
     * into the live app. The Flutter wrapper handles authentication and forwards
     * events through this method.
     *
     * @param {string} event - The socket event name
     * @param {any} data - The event data
     *
     * @example
     * // Called by Flutter wrapper
     * window.pt.receiveSocketEvent('notification', { title: 'New message', text: 'Hello!' });
     * window.pt.receiveSocketEvent('entity_updated', { id: 123, entity_name: 'task', data: {...} });
     */
    receiveSocketEvent: function(event, data) {
      console.log('Socket event received:', event, data);

      // Notify all subscribers
      this.socketEventListeners.forEach(function(listener) {
        try {
          listener(event, data);
        } catch (error) {
          console.error('Error in socket event listener:', error);
        }
      });
    },

    /**
     * Subscribe to socket events
     *
     * This method is called BY the live app to subscribe to socket.io events
     * forwarded by the Flutter wrapper. The callback will be invoked whenever
     * a socket event is received.
     *
     * @param {function} callback - Callback function(event, data) to handle events
     * @returns {function} Unsubscribe function to remove the listener
     *
     * @example
     * // Subscribe to all socket events
     * const unsubscribe = pt.onSocketEvent((event, data) => {
     *   console.log('Received event:', event, data);
     *
     *   if (event === 'notification') {
     *     showNotification(data.title, data.text);
     *   }
     *
     *   if (event === 'entity_updated') {
     *     refreshEntity(data.id);
     *   }
     * });
     *
     * @example
     * // Unsubscribe when done
     * const unsubscribe = pt.onSocketEvent((event, data) => {
     *   // handle events...
     * });
     *
     * // Later...
     * unsubscribe();
     */
    onSocketEvent: function(callback) {
      if (typeof callback !== 'function') {
        throw new Error('Callback must be a function');
      }

      this.socketEventListeners.push(callback);

      // Return unsubscribe function
      var self = this;
      return function unsubscribe() {
        var index = self.socketEventListeners.indexOf(callback);
        if (index > -1) {
          self.socketEventListeners.splice(index, 1);
        }
      };
    },

    /**
     * Subscribe to receive the AI response message for a specific task
     *
     * This method listens for socket events and calls the callback when the AI
     * response message for the specified task_id has finished streaming. It
     * automatically handles truncated messages by fetching the full text.
     *
     * The callback is called once when the `stream_completed` event is received
     * for the task, followed by the final `message` event with the complete
     * AI response.
     *
     * @param {string} taskId - The task_id returned from addMessage() when await_response is false
     * @param {function} callback - Callback function(message) called with the complete AI message
     * @returns {function} Unsubscribe function to remove the listener
     *
     * Message object structure:
     * - id: Message ID (number)
     * - message: Full message text (automatically fetched if truncated)
     * - message_is_truncated: Boolean indicating if original was truncated (always false after fetch)
     * - user_type: 'assistant' for AI responses
     * - type: Message type (e.g., 'message')
     * - created_at: ISO timestamp
     * - chat_uuid: UUID of the chat
     * - reasoning_steps: Array of reasoning steps (if available)
     * - attachments: Array of attached documents
     * - And other message metadata...
     *
     * @example
     * // Send message and wait for AI response via socket
     * const result = await pt.addMessage('What is the weather today?');
     * const taskId = result.task_id;
     *
     * const unsubscribe = pt.onMessageReceived(taskId, (message) => {
     *   console.log('AI Response:', message.message);
     *   console.log('Message ID:', message.id);
     *   unsubscribe(); // Clean up after receiving
     * });
     *
     * @example
     * // Handle long responses that might be truncated
     * const result = await pt.addMessage('Write a detailed essay about AI');
     *
     * pt.onMessageReceived(result.task_id, (message) => {
     *   // message.message is guaranteed to be the full text
     *   // even if it was truncated during streaming
     *   document.getElementById('response').textContent = message.message;
     * });
     *
     * @example
     * // Multiple messages with tracking
     * const pendingResponses = new Map();
     *
     * async function sendAndTrack(text) {
     *   const result = await pt.addMessage(text);
     *   const taskId = result.task_id;
     *
     *   return new Promise((resolve) => {
     *     const unsubscribe = pt.onMessageReceived(taskId, (message) => {
     *       pendingResponses.delete(taskId);
     *       unsubscribe();
     *       resolve(message);
     *     });
     *     pendingResponses.set(taskId, unsubscribe);
     *   });
     * }
     *
     * // Usage
     * const response = await sendAndTrack('Hello!');
     * console.log('Got response:', response.message);
     *
     * @example
     * // Cancel waiting for response
     * const result = await pt.addMessage('Long running query...');
     * const unsubscribe = pt.onMessageReceived(result.task_id, (message) => {
     *   console.log('Response:', message.message);
     * });
     *
     * // User clicks cancel
     * document.getElementById('cancelBtn').onclick = () => {
     *   unsubscribe();
     *   console.log('Stopped waiting for response');
     * };
     */
    onMessageReceived: function(taskId, callback) {
      if (!taskId || typeof taskId !== 'string') {
        throw new Error('taskId must be a non-empty string');
      }
      if (typeof callback !== 'function') {
        throw new Error('callback must be a function');
      }

      var self = this;

      // Track completed streams and pending messages for this task
      var state = {
        streamCompleted: false,
        aiMessageId: null,
        pendingMessage: null
      };

      // Internal handler for socket events
      var socketHandler = function(event, data) {
        // Handle stream_completed event - marks that streaming is done
        if (event === 'stream_completed') {
          // task_id format from server: "original_task_id:ai_message_id"
          var taskIdFromEvent = data.task_id;
          if (taskIdFromEvent && taskIdFromEvent.startsWith(taskId + ':')) {
            state.streamCompleted = true;
            state.aiMessageId = data.ai_message_id;

            // If we already have a pending message, process it now
            if (state.pendingMessage) {
              self._processReceivedMessage(state.pendingMessage, callback);
              cleanup();
            }
          }
        }

        // Handle message event - the actual message data
        if (event === 'message') {
          try {
            var payload = typeof data.payload === 'string' ? JSON.parse(data.payload) : data.payload;

            // Check if this message is for our task (AI response)
            if (payload && payload.user_type === 'assistant') {
              // Match by ai_message_id if we have it from stream_completed
              if (state.aiMessageId && payload.id === state.aiMessageId) {
                if (state.streamCompleted) {
                  self._processReceivedMessage(payload, callback);
                  cleanup();
                } else {
                  state.pendingMessage = payload;
                }
              }
            }
          } catch (e) {
            console.error('Error parsing message payload:', e);
          }
        }
      };

      // Register the socket handler
      var unsubscribeSocket = this.onSocketEvent(socketHandler);

      // Cleanup function
      var cleanup = function() {
        unsubscribeSocket();
        // Remove from messageReceivedListeners if tracked
        if (self.messageReceivedListeners[taskId]) {
          var idx = self.messageReceivedListeners[taskId].indexOf(cleanup);
          if (idx > -1) {
            self.messageReceivedListeners[taskId].splice(idx, 1);
          }
          if (self.messageReceivedListeners[taskId].length === 0) {
            delete self.messageReceivedListeners[taskId];
          }
        }
      };

      // Track this listener
      if (!this.messageReceivedListeners[taskId]) {
        this.messageReceivedListeners[taskId] = [];
      }
      this.messageReceivedListeners[taskId].push(cleanup);

      // Return unsubscribe function
      return cleanup;
    },

    /**
     * Internal method to process a received message and handle truncation
     * @private
     */
    _processReceivedMessage: async function(message, callback) {
      try {
        // Check if message is truncated and fetch full text if needed
        if (message.message_is_truncated === true && message.id) {
          try {
            var fullText = await this.getMessageText(message.id);
            message.message = fullText;
            message.message_is_truncated = false;
          } catch (fetchError) {
            console.error('Failed to fetch full message text:', fetchError);
            // Continue with truncated message rather than failing completely
          }
        }

        // Call the user's callback with the processed message
        callback(message);
      } catch (error) {
        console.error('Error processing received message:', error);
      }
    },

    /**
     * Wait for the AI response message for a specific task
     *
     * Returns a Promise that resolves when the AI has finished generating its response.
     * This is a convenience wrapper around onMessageReceived for async/await usage.
     * Automatically handles truncated messages by fetching the full text.
     *
     * @param {string} taskId - The task_id returned from addMessage()
     * @param {object} options - Optional configuration
     * @param {number} options.timeout - Timeout in milliseconds (default: 120000 = 2 minutes)
     * @returns {Promise<object>} Resolves with the complete AI message object
     *
     * Message object structure:
     * - id: Message ID (number)
     * - message: Full message text (automatically fetched if truncated)
     * - message_is_truncated: Boolean (always false after processing)
     * - user_type: 'assistant' for AI responses
     * - type: Message type (e.g., 'message')
     * - created_at: ISO timestamp
     * - chat_uuid: UUID of the chat
     * - reasoning_steps: Array of reasoning steps (if available)
     * - attachments: Array of attached documents
     *
     * @example
     * // Simple usage - send and wait for response
     * const result = await pt.addMessage('What is 2 + 2?');
     * const response = await pt.waitForMessageReceived(result.task_id);
     * console.log('AI says:', response.message);
     *
     * @example
     * // One-liner pattern
     * const { task_id } = await pt.addMessage('Explain quantum computing');
     * const { message } = await pt.waitForMessageReceived(task_id);
     * document.getElementById('answer').textContent = message;
     *
     * @example
     * // With custom timeout for long responses
     * const result = await pt.addMessage('Write a 5000 word essay');
     * const response = await pt.waitForMessageReceived(result.task_id, {
     *   timeout: 300000  // 5 minutes
     * });
     *
     * @example
     * // Error handling
     * try {
     *   const result = await pt.addMessage('Complex analysis request');
     *   const response = await pt.waitForMessageReceived(result.task_id);
     *   displayResponse(response.message);
     * } catch (error) {
     *   if (error.message.includes('Timeout')) {
     *     showError('Response is taking too long. Please try again.');
     *   } else {
     *     showError(error.message);
     *   }
     * }
     *
     * @example
     * // Process multiple questions in parallel
     * const questions = ['What is AI?', 'What is ML?', 'What is DL?'];
     * const results = await Promise.all(
     *   questions.map(q => pt.addMessage(q))
     * );
     * const responses = await Promise.all(
     *   results.map(r => pt.waitForMessageReceived(r.task_id))
     * );
     * responses.forEach((r, i) => {
     *   console.log(`Q: ${questions[i]}`);
     *   console.log(`A: ${r.message}\n`);
     * });
     *
     * @example
     * // Helper function for common pattern
     * async function ask(question, options = {}) {
     *   const result = await pt.addMessage(question, options);
     *   return pt.waitForMessageReceived(result.task_id);
     * }
     *
     * // Usage
     * const response = await ask('Summarize this document');
     * console.log(response.message);
     */
    waitForMessageReceived: function(taskId, options = {}) {
      if (!taskId || typeof taskId !== 'string') {
        throw new Error('taskId must be a non-empty string');
      }

      var self = this;
      var timeout = options.timeout || 120000; // Default 2 minutes

      return new Promise(function(resolve, reject) {
        var timeoutId = null;
        var unsubscribe = null;

        // Cleanup function
        var cleanup = function() {
          if (timeoutId) {
            clearTimeout(timeoutId);
            timeoutId = null;
          }
          if (unsubscribe) {
            unsubscribe();
            unsubscribe = null;
          }
        };

        // Set timeout
        timeoutId = setTimeout(function() {
          cleanup();
          reject(new Error('Timeout waiting for AI response (task: ' + taskId + ')'));
        }, timeout);

        // Subscribe to message received
        unsubscribe = self.onMessageReceived(taskId, function(message) {
          cleanup();
          resolve(message);
        });
      });
    },

    /**
     * Wait for multiple AI responses to complete
     *
     * Waits for all specified tasks to receive their AI responses. Useful when
     * sending multiple messages in parallel and waiting for all responses.
     * Each task is tracked independently, so responses can arrive in any order.
     *
     * @param {string[]} taskIds - Array of task_ids returned from addMessage()
     * @param {object} options - Optional configuration
     * @param {number} options.timeout - Timeout in milliseconds for ALL responses (default: 120000 = 2 minutes)
     * @param {boolean} options.failFast - If true, reject immediately on first timeout (default: true)
     * @param {function} options.onProgress - Callback(completed, total, message) called as each response arrives
     * @returns {Promise<object[]>} Resolves with array of message objects in same order as taskIds
     *
     * @example
     * // Send multiple questions and wait for all answers
     * const questions = ['What is AI?', 'What is ML?', 'What is DL?'];
     * const results = await Promise.all(questions.map(q => pt.addMessage(q)));
     * const taskIds = results.map(r => r.task_id);
     *
     * const responses = await pt.waitForAllMessagesReceived(taskIds);
     * responses.forEach((r, i) => {
     *   console.log(`Q: ${questions[i]}`);
     *   console.log(`A: ${r.message}`);
     * });
     *
     * @example
     * // With progress tracking
     * const responses = await pt.waitForAllMessagesReceived(taskIds, {
     *   timeout: 180000,
     *   onProgress: (completed, total, message) => {
     *     updateProgressBar(completed / total * 100);
     *     console.log(`${completed}/${total} responses received`);
     *   }
     * });
     *
     * @example
     * // Continue even if some timeout (failFast: false)
     * const responses = await pt.waitForAllMessagesReceived(taskIds, {
     *   failFast: false,
     *   timeout: 60000
     * });
     * // responses may contain null for timed-out tasks
     * const successful = responses.filter(r => r !== null);
     *
     * @example
     * // Batch question helper
     * async function askAll(questions, options = {}) {
     *   const results = await Promise.all(questions.map(q => pt.addMessage(q)));
     *   return pt.waitForAllMessagesReceived(
     *     results.map(r => r.task_id),
     *     options
     *   );
     * }
     *
     * const answers = await askAll(['Q1?', 'Q2?', 'Q3?']);
     */
    waitForAllMessagesReceived: function(taskIds, options = {}) {
      if (!Array.isArray(taskIds) || taskIds.length === 0) {
        throw new Error('taskIds must be a non-empty array');
      }

      var self = this;
      var timeout = options.timeout || 120000;
      var failFast = options.failFast !== false; // Default true
      var onProgress = options.onProgress;

      return new Promise(function(resolve, reject) {
        var results = new Array(taskIds.length).fill(null);
        var completed = 0;
        var unsubscribes = [];
        var timeoutId = null;
        var resolved = false;

        // Cleanup function
        var cleanup = function() {
          if (timeoutId) {
            clearTimeout(timeoutId);
            timeoutId = null;
          }
          unsubscribes.forEach(function(unsub) {
            if (unsub) unsub();
          });
          unsubscribes = [];
        };

        // Check if all done
        var checkComplete = function() {
          if (resolved) return;
          if (completed === taskIds.length) {
            resolved = true;
            cleanup();
            resolve(results);
          }
        };

        // Set global timeout
        timeoutId = setTimeout(function() {
          if (resolved) return;
          
          if (failFast) {
            resolved = true;
            cleanup();
            var pending = taskIds.length - completed;
            reject(new Error('Timeout waiting for ' + pending + ' AI response(s)'));
          } else {
            // Return what we have (nulls for incomplete)
            resolved = true;
            cleanup();
            resolve(results);
          }
        }, timeout);

        // Subscribe to each task
        taskIds.forEach(function(taskId, index) {
          var unsub = self.onMessageReceived(taskId, function(message) {
            if (resolved) return;
            
            results[index] = message;
            completed++;
            
            if (onProgress) {
              try {
                onProgress(completed, taskIds.length, message);
              } catch (e) {
                console.error('Error in onProgress callback:', e);
              }
            }
            
            checkComplete();
          });
          unsubscribes.push(unsub);
        });
      });
    },

    // ============================================================================
    // DOCUMENT CHANGE EVENT HANDLING
    // ============================================================================

    /**
     * Subscribe to document change events
     *
     * This method listens for `document_change` socket events and calls the callback
     * whenever a document's status, extracted text, or indexing state changes.
     * Useful for tracking document processing progress after uploads.
     *
     * @param {function} callback - Callback function(document) called with document change data
     * @param {object} options - Optional filtering options
     * @param {number} options.documentId - Only receive events for this specific document ID
     * @param {number[]} options.documentIds - Only receive events for these document IDs
     * @param {string} options.status - Only receive events when document reaches this status ('Added', 'Ready', 'Error')
     * @param {string[]} options.statuses - Only receive events for these statuses
     * @returns {function} Unsubscribe function to remove the listener
     *
     * Document change object structure:
     * - id: Document ID (number)
     * - uuid: Document UUID (string)
     * - name: Document filename (string)
     * - mimetype: MIME type (string, e.g., 'image/png', 'application/pdf')
     * - status: Document status ('Added', 'Ready', 'Error')
     * - extracted_text_size: Size of extracted text in characters (number or null)
     * - indexed: Whether document is indexed for RAG search ('True' or 'False')
     * - path: Document path in folder structure (string)
     * - chat_uuid: UUID of the chat containing the document (string)
     * - document_in_chat_status: Role of the document in the chat ('archived', 'search', 'attached', 'context')
     * - download_url: URL to download the document (string)
     *
     * Document status lifecycle (DocumentStatus):
     * - 'Added':     File uploaded; original file present, no text extracted yet
     * - 'Loaded':    Text has been extracted from the file
     * - 'Processed': Chunks have been created (for documents that need indexing)
     * - 'Ready':     Chunks indexed; document is ready for semantic search / RAG
     * - 'Error':     Error during extraction or indexing
     *
     * @example
     * // Subscribe to all document changes
     * const unsubscribe = pt.onDocumentChanged((doc) => {
     *   console.log(`Document ${doc.name} changed:`);
     *   console.log(`  Status: ${doc.status}`);
     *   console.log(`  Indexed: ${doc.indexed}`);
     *   console.log(`  Text size: ${doc.extracted_text_size}`);
     * });
     *
     * @example
     * // Track a specific document after upload
     * const result = await pt.uploadFiles(form);
     * const docId = result.documents[0].id;
     *
     * const unsubscribe = pt.onDocumentChanged((doc) => {
     *   console.log(`Document ${doc.name}: ${doc.status}`);
     *   if (doc.status === 'Ready') {
     *     console.log('Document ready! Text size:', doc.extracted_text_size);
     *     unsubscribe();
     *   }
     * }, { documentId: docId });
     *
     * @example
     * // Only listen for 'Ready' status
     * pt.onDocumentChanged(async (doc) => {
     *   console.log(`${doc.name} is now Ready`);
     *   // Ready is not "has text" (archived files are stored without extraction).
     *   // The callback is not awaited: handle failures here.
     *   try {
     *     const { text } = await pt.waitForDocumentText(doc.id);
     *     processDocument(text);
     *   } catch (error) {
     *     console.error(`Could not read ${doc.name}:`, error.message);
     *   }
     * }, { status: 'Ready' });
     *
     * @example
     * // Track multiple documents from batch upload
     * const result = await pt.uploadFiles(form);
     * const docIds = result.documents.map(d => d.id);
     * const readyDocs = new Set();
     *
     * const unsubscribe = pt.onDocumentChanged((doc) => {
     *   if (doc.status === 'Ready') {
     *     readyDocs.add(doc.id);
     *     updateProgress(readyDocs.size, docIds.length);
     *
     *     if (readyDocs.size === docIds.length) {
     *       console.log('All documents ready!');
     *       unsubscribe();
     *       processAllDocuments();
     *     }
     *   }
     * }, { documentIds: docIds });
     *
     * @example
     * // Handle errors
     * pt.onDocumentChanged((doc) => {
     *   if (doc.status === 'Error') {
     *     showError(`Failed to process ${doc.name}`);
     *   } else if (doc.status === 'Ready') {
     *     showSuccess(`${doc.name} processed successfully`);
     *   }
     * }, { statuses: ['Ready', 'Error'] });
     */
    onDocumentChanged: function(callback, options = {}) {
      if (typeof callback !== 'function') {
        throw new Error('callback must be a function');
      }

      var self = this;

      // Normalize options for easier matching
      var filterDocIds = null;
      if (options.documentId) {
        filterDocIds = [options.documentId];
      } else if (options.documentIds && Array.isArray(options.documentIds)) {
        filterDocIds = options.documentIds;
      }

      var filterStatuses = null;
      if (options.status) {
        filterStatuses = [options.status];
      } else if (options.statuses && Array.isArray(options.statuses)) {
        filterStatuses = options.statuses;
      }

      // Internal handler for socket events
      var socketHandler = function(event, data) {
        if (event !== 'document_change') {
          return;
        }

        try {
          var payload = data.payload || data;

          // Apply document ID filter
          if (filterDocIds && !filterDocIds.includes(payload.id)) {
            return;
          }

          // Apply status filter
          if (filterStatuses && !filterStatuses.includes(payload.status)) {
            return;
          }

          // Call the user's callback
          callback(payload);
        } catch (error) {
          console.error('Error in document change handler:', error);
        }
      };

      // Register the socket handler
      var unsubscribeSocket = this.onSocketEvent(socketHandler);

      // Create listener entry
      var listenerEntry = {
        callback: callback,
        options: options,
        unsubscribe: null
      };

      // Cleanup function
      var cleanup = function() {
        unsubscribeSocket();
        var idx = self.documentChangedListeners.indexOf(listenerEntry);
        if (idx > -1) {
          self.documentChangedListeners.splice(idx, 1);
        }
      };

      listenerEntry.unsubscribe = cleanup;

      // Track this listener
      this.documentChangedListeners.push(listenerEntry);

      // Return unsubscribe function
      return cleanup;
    },

    /**
     * Wait for a document to reach 'Ready' status
     *
     * Returns a Promise that resolves when the document has been processed as far
     * as its role in the chat (attachmentMode) needs.
     *
     * 'Ready' does NOT mean the text is available: an 'archived' document (the
     * uploadFiles / saveDocument default) is Ready as soon as it is stored, with no
     * text extracted. To read a document's text, call pt.waitForDocumentText()
     * (or pt.getDocumentText() and handle its 'processing' answer) instead.
     *
     * @param {number} documentId - The document ID to wait for
     * @param {object} options - Optional configuration
     * @param {number} options.timeout - Timeout in milliseconds (default: 60000 = 60 seconds)
     * @param {boolean} options.rejectOnError - If true, reject promise on 'Error' status (default: true)
     * @returns {Promise<object>} Resolves with the document object when ready
     *
     * @example
     * // Upload and wait for document to be ready
     * const result = await pt.uploadFiles(form);
     * const docId = result.documents[0].id;
     *
     * try {
     *   const doc = await pt.waitForDocumentReady(docId);
     *   console.log('Document ready:', doc.id);
     *
     *   // Ready is not "has text": wait for the text itself
     *   const { text } = await pt.waitForDocumentText(docId);
     *   console.log('Extracted text:', text);
     * } catch (error) {
     *   console.error('Document processing failed:', error.message);
     * }
     *
     * @example
     * // With custom timeout
     * const doc = await pt.waitForDocumentReady(docId, { timeout: 120000 }); // 2 minutes
     *
     * @example
     * // Upload multiple files and wait for all
     * const result = await pt.uploadFiles(form);
     * const docIds = result.documents.map(d => d.id);
     *
     * const readyDocs = await Promise.all(
     *   docIds.map(id => pt.waitForDocumentReady(id))
     * );
     * console.log('All documents ready:', readyDocs.map(d => d.name));
     *
     * @example
     * // Handle timeout gracefully
     * try {
     *   const doc = await pt.waitForDocumentReady(docId, { timeout: 30000 });
     *   processDocument(doc);
     * } catch (error) {
     *   if (error.message.toLowerCase().includes('timeout')) {
     *     showMessage('Document is taking longer than expected...');
     *     // Could retry or show manual refresh option
     *   } else {
     *     showError(error.message);
     *   }
     * }
     *
     * @example
     * // Don't reject on error, handle manually
     * const doc = await pt.waitForDocumentReady(docId, { rejectOnError: false });
     * if (doc.status === 'Error') {
     *   console.log('Document failed, but we can handle it');
     * } else {
     *   console.log('Document ready');
     * }
     */
    waitForDocumentReady: function(documentId, options = {}) {
      if (!documentId || typeof documentId !== 'number') {
        throw new Error('documentId must be a valid number');
      }

      var self = this;
      var timeout = options.timeout || 60000; // Default 60 seconds
      var rejectOnError = options.rejectOnError !== false; // Default true

      return new Promise(function(resolve, reject) {
        var timeoutId = null;
        var unsubscribe = null;

        // Cleanup function
        var cleanup = function() {
          if (timeoutId) {
            clearTimeout(timeoutId);
            timeoutId = null;
          }
          if (unsubscribe) {
            unsubscribe();
            unsubscribe = null;
          }
        };

        // Set timeout
        timeoutId = setTimeout(function() {
          cleanup();
          reject(new Error('Timeout waiting for document ' + documentId + ' to be ready'));
        }, timeout);

        // Subscribe to document changes
        unsubscribe = self.onDocumentChanged(function(doc) {
          if (doc.status === 'Ready') {
            cleanup();
            resolve(doc);
          } else if (doc.status === 'Error') {
            cleanup();
            if (rejectOnError) {
              reject(new Error('Document ' + documentId + ' processing failed'));
            } else {
              resolve(doc);
            }
          }
          // Continue waiting for 'Added' or other intermediate statuses
        }, { documentId: documentId });

        // Also check current status immediately (document might already be ready)
        self.getDocumentStatus(documentId).then(function(status) {
          if (status.document_status === 'Ready') {
            cleanup();
            resolve({
              id: documentId,
              status: 'Ready',
              // Note: This is a minimal object; full data comes from socket event
              _fromInitialCheck: true
            });
          } else if (status.document_status === 'Error' || status.document_status === 'failed') {
            cleanup();
            if (rejectOnError) {
              reject(new Error('Document ' + documentId + ' processing failed'));
            } else {
              resolve({
                id: documentId,
                status: 'Error',
                _fromInitialCheck: true
              });
            }
          }
          // Otherwise, wait for socket events
        }).catch(function(error) {
          // If we can't check status, just wait for socket events
          console.warn('Could not check initial document status:', error);
        });
      });
    },

    /**
     * Wait for multiple documents to be ready
     *
     * Waits for all specified documents to reach 'Ready' status. Useful after
     * uploading multiple files when you need all of them processed before continuing.
     * Each document is tracked independently via socket events.
     *
     * @param {number[]} documentIds - Array of document IDs to wait for
     * @param {object} options - Optional configuration
     * @param {number} options.timeout - Timeout in milliseconds for ALL documents (default: 120000 = 2 minutes)
     * @param {boolean} options.failFast - If true, reject immediately on first Error (default: true)
     * @param {boolean} options.rejectOnError - If true, reject on document processing errors (default: true)
     * @param {function} options.onProgress - Callback(completed, total, document) called as each document becomes ready
     * @returns {Promise<object[]>} Resolves with array of document objects in same order as documentIds
     *
     * @example
     * // Upload multiple files and wait for all to be ready
     * const result = await pt.uploadFiles(form);
     * const docIds = result.documents.map(d => d.id);
     *
     * const readyDocs = await pt.waitForAllDocumentsReady(docIds);
     * console.log('All documents ready:', readyDocs.map(d => d.name));
     *
     * @example
     * // With progress tracking
     * const readyDocs = await pt.waitForAllDocumentsReady(docIds, {
     *   timeout: 180000,
     *   onProgress: (completed, total, doc) => {
     *     updateProgressBar(completed / total * 100);
     *     console.log(`${doc.name} ready (${completed}/${total})`);
     *   }
     * });
     *
     * @example
     * // Continue even if some fail (failFast: false)
     * const docs = await pt.waitForAllDocumentsReady(docIds, {
     *   failFast: false,
     *   rejectOnError: false
     * });
     * const successful = docs.filter(d => d && d.status === 'Ready');
     * const failed = docs.filter(d => d && d.status === 'Error');
     * console.log(`${successful.length} ready, ${failed.length} failed`);
     *
     * @example
     * // Upload and wait helper
     * async function uploadAndWait(formData, folder) {
     *   const result = await pt.uploadFiles(formData, folder);
     *   const docIds = result.documents.map(d => d.id);
     *   return pt.waitForAllDocumentsReady(docIds);
     * }
     *
     * const docs = await uploadAndWait(form, 'reports');
     */
    waitForAllDocumentsReady: function(documentIds, options = {}) {
      if (!Array.isArray(documentIds) || documentIds.length === 0) {
        throw new Error('documentIds must be a non-empty array');
      }

      var self = this;
      var timeout = options.timeout || 120000; // Default 2 minutes for batch
      var failFast = options.failFast !== false; // Default true
      var rejectOnError = options.rejectOnError !== false; // Default true
      var onProgress = options.onProgress;

      return new Promise(function(resolve, reject) {
        var results = new Array(documentIds.length).fill(null);
        var completed = 0;
        var unsubscribe = null;
        var timeoutId = null;
        var resolved = false;
        var pendingIds = new Set(documentIds);

        // Cleanup function
        var cleanup = function() {
          if (timeoutId) {
            clearTimeout(timeoutId);
            timeoutId = null;
          }
          if (unsubscribe) {
            unsubscribe();
            unsubscribe = null;
          }
        };

        // Mark document as complete
        var markComplete = function(docId, doc) {
          if (resolved) return;
          if (!pendingIds.has(docId)) return; // Already processed
          
          pendingIds.delete(docId);
          var index = documentIds.indexOf(docId);
          if (index !== -1) {
            results[index] = doc;
            completed++;
            
            if (onProgress) {
              try {
                onProgress(completed, documentIds.length, doc);
              } catch (e) {
                console.error('Error in onProgress callback:', e);
              }
            }
          }
          
          // Check if all done
          if (pendingIds.size === 0) {
            resolved = true;
            cleanup();
            resolve(results);
          }
        };

        // Handle error
        var handleError = function(docId, doc) {
          if (resolved) return;
          
          if (failFast && rejectOnError) {
            resolved = true;
            cleanup();
            reject(new Error('Document ' + docId + ' processing failed'));
          } else {
            // Mark as complete with error status
            markComplete(docId, doc);
          }
        };

        // Set global timeout
        timeoutId = setTimeout(function() {
          if (resolved) return;
          
          if (failFast) {
            resolved = true;
            cleanup();
            reject(new Error('Timeout waiting for ' + pendingIds.size + ' document(s) to be ready'));
          } else {
            // Return what we have (nulls for incomplete)
            resolved = true;
            cleanup();
            resolve(results);
          }
        }, timeout);

        // Subscribe to document changes for all documents
        unsubscribe = self.onDocumentChanged(function(doc) {
          if (resolved) return;
          if (!pendingIds.has(doc.id)) return;
          
          if (doc.status === 'Ready') {
            markComplete(doc.id, doc);
          } else if (doc.status === 'Error') {
            handleError(doc.id, doc);
          }
          // Ignore 'Added' and other intermediate statuses
        }, { documentIds: documentIds });

        // Check initial status for all documents (some might already be ready)
        documentIds.forEach(function(docId) {
          self.getDocumentStatus(docId).then(function(status) {
            if (resolved) return;
            
            if (status.document_status === 'Ready') {
              markComplete(docId, {
                id: docId,
                status: 'Ready',
                _fromInitialCheck: true
              });
            } else if (status.document_status === 'Error' || status.document_status === 'failed') {
              handleError(docId, {
                id: docId,
                status: 'Error',
                _fromInitialCheck: true
              });
            }
          }).catch(function(error) {
            console.warn('Could not check initial status for document ' + docId + ':', error);
          });
        });
      });
    },

    // ============================================================================
    // ENTITY CHANGE EVENT HANDLING
    // ============================================================================

    /**
     * Subscribe to entity change events
     *
     * This method listens for `chat_db_updated` socket events and calls the callback
     * whenever an entity is inserted, updated, or deleted. Useful for multi-user apps
     * where you need to refresh the UI when another user modifies data.
     *
     * @param {function} callback - Callback function(event) called with entity change data
     * @param {object} options - Optional filtering options
     * @param {string} options.action - Only receive events for this action ('inserted', 'updated', 'deleted')
     * @param {string[]} options.actions - Only receive events for these actions
     * @param {number} options.entityId - Only receive events for this specific entity ID
     * @param {number[]} options.entityIds - Only receive events for these entity IDs
     * @param {string} options.entityName - Only receive events for this entity type (available for 'inserted' action)
     * @returns {function} Unsubscribe function to remove the listener
     *
     * Event object structure (varies by action):
     *
     * For 'inserted' (single):
     * - action: 'inserted'
     * - chat_id: Chat ID (number)
     * - chat_uuid: Chat UUID (string)
     * - entity_id: The inserted entity ID (number)
     * - entity_name: Entity type name (string, e.g., 'product', 'order')
     * - creator_user_id: User who created the entity (number or null)
     * - created_at: Creation timestamp (string)
     * - updated_at: Update timestamp (string)
     *
     * For 'inserted' (batch):
     * - action: 'inserted'
     * - chat_id: Chat ID (number)
     * - chat_uuid: Chat UUID (string)
     * - entity_name: Entity type name (string)
     * - inserted_entity_ids: Array of inserted entity IDs (number[])
     *
     * For 'updated' (single):
     * - action: 'updated'
     * - chat_id: Chat ID (number)
     * - chat_uuid: Chat UUID (string)
     * - entity_id: The updated entity ID (number)
     * - updated_at: Update timestamp (string)
     *
     * For 'updated' (batch):
     * - action: 'updated'
     * - chat_id: Chat ID (number)
     * - chat_uuid: Chat UUID (string)
     * - updated_entity_ids: Array of updated entity IDs (number[])
     *
     * For 'deleted' (single):
     * - action: 'deleted'
     * - chat_id: Chat ID (number)
     * - chat_uuid: Chat UUID (string)
     * - entity_id: The deleted entity ID (number)
     *
     * For 'deleted' (batch):
     * - action: 'deleted'
     * - chat_id: Chat ID (number)
     * - chat_uuid: Chat UUID (string)
     * - deleted_entity_ids: Array of deleted entity IDs (number[])
     *
     * @example
     * // Subscribe to all entity changes
     * const unsubscribe = pt.onEntityChanged((event) => {
     *   console.log(`Entity ${event.action}:`, event);
     *   refreshUI();
     * });
     *
     * @example
     * // Only listen for updates
     * pt.onEntityChanged((event) => {
     *   const ids = event.updated_entity_ids || [event.entity_id];
     *   console.log('Entities updated:', ids);
     *   ids.forEach(id => refreshEntity(id));
     * }, { action: 'updated' });
     *
     * @example
     * // Track specific entities
     * const productIds = [101, 102, 103];
     * pt.onEntityChanged((event) => {
     *   console.log('Tracked product changed:', event);
     *   reloadProducts();
     * }, { entityIds: productIds, actions: ['updated', 'deleted'] });
     *
     * @example
     * // Handle deletions to remove from UI
     * pt.onEntityChanged((event) => {
     *   const ids = event.deleted_entity_ids || [event.entity_id];
     *   ids.forEach(id => removeFromUI(id));
     * }, { action: 'deleted' });
     *
     * @example
     * // Filter by entity type (only for inserts)
     * pt.onEntityChanged((event) => {
     *   console.log('New order created:', event.entity_id);
     *   showNotification('New order received!');
     * }, { action: 'inserted', entityName: 'order' });
     */
    onEntityChanged: function(callback, options) {
      if (typeof callback !== 'function') {
        throw new Error('callback must be a function');
      }

      options = options || {};
      var self = this;

      // Normalize options for easier matching
      var filterActions = null;
      if (options.action) {
        filterActions = [options.action];
      } else if (options.actions && Array.isArray(options.actions)) {
        filterActions = options.actions;
      }

      var filterEntityIds = null;
      if (options.entityId) {
        filterEntityIds = [options.entityId];
      } else if (options.entityIds && Array.isArray(options.entityIds)) {
        filterEntityIds = options.entityIds;
      }

      var filterEntityName = options.entityName || null;

      // Internal handler for socket events
      var socketHandler = function(event, data) {
        if (event !== 'chat_db_updated' && event !== 'collection_db_updated') {
          return;
        }

        try {
          var payload = data.payload || data;

          // Apply action filter
          if (filterActions && !filterActions.includes(payload.action)) {
            return;
          }

          // Apply entity name filter (only available for 'inserted' events)
          if (filterEntityName && payload.entity_name !== filterEntityName) {
            return;
          }

          // Apply entity ID filter
          if (filterEntityIds) {
            var eventEntityIds = [];

            // Collect all entity IDs from the event
            if (payload.entity_id) {
              eventEntityIds.push(payload.entity_id);
            }
            if (payload.inserted_entity_ids) {
              eventEntityIds = eventEntityIds.concat(payload.inserted_entity_ids);
            }
            if (payload.updated_entity_ids) {
              eventEntityIds = eventEntityIds.concat(payload.updated_entity_ids);
            }
            if (payload.deleted_entity_ids) {
              eventEntityIds = eventEntityIds.concat(payload.deleted_entity_ids);
            }

            // Check if any of the event's entity IDs match our filter
            var hasMatch = eventEntityIds.some(function(id) {
              return filterEntityIds.includes(id);
            });

            if (!hasMatch) {
              return;
            }
          }

          // Call the user's callback
          callback(payload);
        } catch (error) {
          console.error('Error in entity change handler:', error);
        }
      };

      // Register the socket handler
      var unsubscribeSocket = this.onSocketEvent(socketHandler);

      // Create listener entry
      var listenerEntry = {
        callback: callback,
        options: options,
        unsubscribe: null
      };

      // Cleanup function
      var cleanup = function() {
        unsubscribeSocket();
        var idx = self.entityChangedListeners.indexOf(listenerEntry);
        if (idx > -1) {
          self.entityChangedListeners.splice(idx, 1);
        }
      };

      listenerEntry.unsubscribe = cleanup;

      // Track this listener
      this.entityChangedListeners.push(listenerEntry);

      // Return unsubscribe function
      return cleanup;
    },

    /**
     * Execute an action on the server
     * @param {string} actionName - The name of the action to execute
     * @param {object} actionParams - Parameters to pass to the action
     * @param {Array<File|Blob>|FileList} [files] - Optional files sent with the action as `files` parts
     * @returns {Promise<object>} The response from the server
     */
    action: async function(actionName, actionParams = {}, files = []) {
      if (!this.chatId || !this.csrfToken || !this.scopedToken) {
        console.error('pt.action validation failed:', {
          hasChatId: !!this.chatId,
          hasCsrfToken: !!this.csrfToken,
          hasScopedToken: !!this.scopedToken
        });
        throw new Error('PrimeThink library not initialized. Call pt.init() first.');
      }

      console.log('pt.action called:', { action: actionName, params: actionParams });

      try {
        // Always use FormData to match API expectations
        const formData = new FormData();
        formData.append('action_data', JSON.stringify({
          action: actionName,
          params: actionParams
        }));
        for (const file of Array.from(files || [])) {
          formData.append('files', file, file.name || 'file');
        }

        // Content-Type is deliberately unset: the browser adds it with the
        // multipart boundary. _liveFetch attaches the auth headers.
        const response = await this._liveFetch(this._getUrl(`/api/v1/live/${this.chatId}/action`), {
          method: 'POST',
          body: formData
        });

        const result = await response.json();

        if (!response.ok) {
          // Server returned an error response. `detail` may be a structured
          // validation error ({code, message, ...}) - surface its code and
          // message rather than stringifying the object into "[object Object]".
          const detail = result.detail;
          let errorMsg = result.error;
          if (!errorMsg && detail && typeof detail === 'object' && detail.message) {
            errorMsg = detail.code ? `${detail.code}: ${detail.message}` : detail.message;
          }
          errorMsg = errorMsg || (typeof detail === 'string' ? detail : null) || 'Action failed';
          console.error('pt.action error response:', result);
          const error = new Error(errorMsg);
          if (detail && typeof detail === 'object' && detail.code) {
            error.code = detail.code;
          }
          throw error;
        }

        if (!result.success) {
          // Action failed with error details
          console.error('pt.action failed:', result);
          throw new Error(result.error || 'Action failed');
        }

        return result;
      } catch (error) {
        console.error('pt.action error:', error);
        throw error;
      }
    },

    /**
     * Reload the current page
     */
    reload: function() {
      window.location.reload();
    },

    /**
     * Navigate to a different live page
     * @param {string} chatId - The chat ID to navigate to
     */
    navigate: function(chatId) {
      window.location.href = `/api/v1/live/${chatId}`;
    },

    // ============================================================================
    // DIRECT TOOL CALL
    // ============================================================================

    /**
     * Call an agent tool directly, bypassing the LLM
     *
     * This method allows you to invoke a specific tool on the agent without
     * going through the normal LLM processing. The tool is called directly
     * with the provided arguments and returns the raw tool output.
     *
     * @param {string} toolName - The name of the tool to call (e.g., 'notify_user', 'manage_list_organizations')
     * @param {object} toolArgs - The arguments to pass to the tool (optional, defaults to {})
     * @param {object} options - Additional options
     * @param {boolean} options.awaitResponse - If true (default), wait for the tool result; if false, return immediately with task_id
     * @returns {Promise<object>} The tool result or task info
     *
     * Response structure (when awaitResponse=true):
     * - tool_name: The name of the tool called
     * - tool_args: The arguments passed to the tool
     * - result: The parsed tool output (object if JSON, string otherwise)
     *
     * Response structure (when awaitResponse=false):
     * - tool_name: The name of the tool called
     * - tool_args: The arguments passed to the tool
     * - task_id: The task ID for tracking the async response
     * - message: Status message
     *
     * @example
     * // Simple tool call with no arguments
     * const result = await pt.callToolDirect('manage_list_organizations');
     * console.log(result.result.organizations);
     *
     * @example
     * // Tool call with arguments
     * const result = await pt.callToolDirect('notify_user', { text: 'Hello from the live app!' });
     * console.log(result.result); // "User notified"
     *
     * @example
     * // Search for matters
     * const result = await pt.callToolDirect('manage_search_matters_by_text', {
     *   search_query: 'trademark',
     *   limit: 10
     * });
     * console.log(result.result.matters);
     *
     * @example
     * // Async call (don't wait for response)
     * const result = await pt.callToolDirect('long_running_tool', { data: 'test' }, { awaitResponse: false });
     * console.log('Task started:', result.task_id);
     * // Use pt.onMessageReceived(result.task_id, callback) to get the response later
     *
     * @example
     * // Error handling
     * try {
     *   const result = await pt.callToolDirect('unknown_tool');
     * } catch (error) {
     *   console.error('Tool call failed:', error.message);
     * }
     */
    callToolDirect: async function(toolName, toolArgs = {}, options = {}) {
      if (!toolName || typeof toolName !== 'string') {
        throw new Error('toolName must be a non-empty string');
      }

      const awaitResponse = options.awaitResponse !== false; // Default true

      const response = await this.action('call_tool_direct', {
        tool_name: toolName,
        tool_args: toolArgs,
        await_response: awaitResponse
      });

      return response.result;
    },

    // ============================================================================
    // DATABASE CRUD OPERATIONS
    // ============================================================================

    /**
     * Initialize the database for the current chat's group
     * @returns {Promise<object>} Initialization result with schema and table_created status
     * @example
     * const result = await pt.initDb();
     * // { message: "Database initialized for group 123", schema: "group_123", table_created: true }
     */
    initDb: async function() {
      const response = await this.action('init_db', {});
      return response.result;
    },

    /**
     * List entities with optional filtering
     * @param {object} options - Filter options
     * @param {string[]} options.entityNames - Array of entity names to filter (e.g., ['user', 'product'])
     * @param {object} options.filters - JSON field filters with operator support
     * @param {number} options.limit - Maximum number of results (offset-based pagination). Default 100, max 1000
     * @param {number} options.offset - Number of results to skip (offset-based pagination)
     * @param {number} options.page - Page number for page-based pagination (1-indexed)
     * @param {number} options.pageSize - Items per page for page-based pagination (max 1000)
     * @param {boolean} options.returnMetadata - If true, returns {entities, count, pagination} instead of just entities array
     * @returns {Promise<object[]|object>} Array of entities, or object with metadata if returnMetadata=true
     *
     * Row limits: one call returns at most 1000 rows, and only the newest 100
     * when no limit/page is given. A larger limit is clamped to 1000. To read
     * more, use returnMetadata and page while pagination.has_more is true
     * (pagination.next_offset is the offset of the next page).
     *
     * Filter operators:
     * - Exact match: {status: 'active'}
     * - Contains (case-insensitive): {text: {$contains: 'search'}}
     * - Like patterns: {text: {$ilike: '%search%'}} or {text: {$like: '%search%'}}
     * - In array (multi-select): {status: {$in: ['active', 'pending']}}
     * - Greater than: {age: {$gt: 25}}
     * - Greater than or equal: {age: {$gte: 25}}
     * - Less than: {age: {$lt: 50}}
     * - Less than or equal: {age: {$lte: 50}}
     * - Not equal: {status: {$ne: 'deleted'}}
     * - OR logic: {$or: [{status: 'active'}, {priority: 'high'}]}
     * - Creator filter: {creator_user_id: 123} or {creator_user_id: {$in: [123, 456]}}
     *
     * @example
     * // Exact match
     * const activeUsers = await pt.list({
     *   entityNames: ['user'],
     *   filters: { status: 'active' },
     *   limit: 10
     * });
     *
     * @example
     * // Partial text search (case-insensitive)
     * const searchResults = await pt.list({
     *   entityNames: ['task'],
     *   filters: { text: { $contains: 'grocery' } }
     * });
     *
     * @example
     * // Numeric comparison
     * const adults = await pt.list({
     *   entityNames: ['user'],
     *   filters: { age: { $gte: 18 } }
     * });
     *
     * @example
     * // Multi-select (IN operator)
     * const filteredTasks = await pt.list({
     *   entityNames: ['task'],
     *   filters: { status: { $in: ['active', 'pending', 'in_progress'] } }
     * });
     *
     * @example
     * // OR logic - find tasks that are either active OR high priority
     * const urgentTasks = await pt.list({
     *   entityNames: ['task'],
     *   filters: {
     *     $or: [
     *       { status: 'active' },
     *       { priority: 'high' }
     *     ]
     *   }
     * });
     *
     * @example
     * // Complex: OR logic with additional AND filters
     * const complexQuery = await pt.list({
     *   entityNames: ['task'],
     *   filters: {
     *     completed: false,  // AND condition
     *     $or: [              // OR conditions
     *       { status: 'urgent' },
     *       { assignee: 'john' }
     *     ]
     *   }
     * });
     *
     * @example
     * // Filter by creator (get entities created by specific user)
     * const myEntities = await pt.list({
     *   entityNames: ['task'],
     *   filters: { creator_user_id: 123 }
     * });
     *
     * @example
     * // Filter by multiple creators
     * const teamEntities = await pt.list({
     *   entityNames: ['task'],
     *   filters: { creator_user_id: { $in: [123, 456, 789] } }
     * });
     *
     * @example
     * // Offset-based pagination
     * const page1 = await pt.list({
     *   entityNames: ['task'],
     *   limit: 20,
     *   offset: 0
     * });
     *
     * @example
     * // Page-based pagination with metadata
     * const result = await pt.list({
     *   entityNames: ['task'],
     *   page: 1,
     *   pageSize: 20,
     *   returnMetadata: true
     * });
     * console.log(result.entities);  // Array of tasks
     * console.log(result.count);     // Number of tasks returned
     * console.log(result.pagination.has_more);  // true if more pages available
     *
     * @example
     * // Load every matching row, 500 at a time
     * const all = [];
     * let offset = 0;
     * while (offset !== null) {
     *   const page = await pt.list({ entityNames: ['task'], limit: 500, offset, returnMetadata: true });
     *   all.push(...page.entities);
     *   offset = page.pagination.next_offset;
     * }
     */
    list: async function(options = {}) {
      const response = await this.action('list', {
        entity_names: options.entityNames,
        filters: options.filters,
        limit: options.limit,
        offset: options.offset,
        page: options.page,
        page_size: options.pageSize
      });

      const result = response.result;

      // For backward compatibility: if returnMetadata is not set, return just entities array
      if (options.returnMetadata === true) {
        return {
          entities: result.entities,
          count: result.count,
          pagination: result.pagination
        };
      }

      // Default: return just the entities array (backward compatible)
      return result.entities;
    },

    /**
     * List entities with page-based pagination (convenience method)
     * @param {object} options - Pagination options
     * @param {string[]} options.entityNames - Array of entity names to filter
     * @param {object} options.filters - JSON field filters with operator support
     * @param {number} options.page - Page number (1-indexed)
     * @param {number} options.pageSize - Number of items per page
     * @returns {Promise<{entities: object[], count: number, pagination: object}>} Paginated results
     * @example
     * // Get page 2 with 10 items per page
     * const result = await pt.paginate({
     *   entityNames: ['task'],
     *   page: 2,
     *   pageSize: 10
     * });
     * console.log(result.entities);  // Array of entities
     * console.log(result.pagination.has_more);  // true if more pages exist
     */
    paginate: async function(options = {}) {
      if (!options.page || !options.pageSize) {
        throw new Error('page and pageSize are required for paginate()');
      }
      return await this.list(options);
    },

    /**
     * Get a single entity by ID
     * @param {number} entityId - The entity ID
     * @returns {Promise<object>} The entity object
     * @example
     * const task = await pt.get(123);
     * console.log(task.data.text);
     */
    get: async function(entityId) {
      if (!entityId) {
        throw new Error('entityId is required');
      }
      const response = await this.action('get', {
        entity_id: entityId
      });
      return response.result;
    },

    /**
     * Add a new entity
     * @param {string} entityName - The entity type (e.g., 'user', 'product')
     * @param {object} data - The entity data as a plain object
     * @returns {Promise<object>} The created entity with id, entity_name, data, timestamps
     * @example
     * const user = await pt.add('user', {
     *   name: 'John Doe',
     *   email: 'john@example.com',
     *   age: 30
     * });
     */
    add: async function(entityName, data) {
      if (!entityName || !data) {
        throw new Error('entityName and data are required');
      }
      const response = await this.action('add', {
        entity_name: entityName,
        data: data
      });
      return response.result;
    },

    /**
     * Edit an existing entity
     * @param {number} entityId - The entity ID to edit
     * @param {object} data - The new entity data
     * @param {boolean} merge - If true, merge with existing data; if false, replace entirely (default: false)
     * @param {string} ifUnchangedSince - Optional ISO timestamp for optimistic locking. Update only succeeds if entity hasn't been modified since this timestamp
     * @returns {Promise<object>} The updated entity, or {conflict: true, currentEntity: {...}} if optimistic lock fails
     * @example
     * // Replace all data (default behavior)
     * const updated = await pt.edit(123, {
     *   name: 'Jane Doe',
     *   email: 'jane@example.com',
     *   age: 31
     * });
     *
     * @example
     * // Merge with existing data (preserves fields not in update)
     * const updated = await pt.edit(123, {
     *   age: 32  // Only update age, keep other fields
     * }, true);
     *
     * @example
     * // Optimistic locking - prevent overwriting concurrent changes
     * const task = await pt.get(123);
     * const result = await pt.edit(123, { status: 'done' }, true, task.updated_at);
     * if (result.conflict) {
     *   console.log('Conflict! Current version:', result.currentEntity);
     * }
     */
    edit: async function(entityId, data, merge = false, ifUnchangedSince = null) {
      if (!entityId || !data) {
        throw new Error('entityId and data are required');
      }
      const params = {
        entity_id: entityId,
        data: data,
        merge: merge
      };
      if (ifUnchangedSince) {
        params.if_unchanged_since = ifUnchangedSince;
      }
      const response = await this.action('edit', params);
      return response.result;
    },

    /**
     * Delete an entity
     * @param {number} entityId - The entity ID to delete
     * @returns {Promise<object>} Success message
     * @example
     * await pt.delete(123);
     */
    delete: async function(entityId) {
      if (!entityId) {
        throw new Error('entityId is required');
      }
      const response = await this.action('delete', {
        entity_id: entityId
      });
      return response.result;
    },

    /**
     * Create multiple entities in a single transaction
     * @param {string} entityName - The entity type for all entities
     * @param {object[]} dataArray - Array of data objects to create
     * @returns {Promise<object[]>} Array of result objects with success status and entity or error
     *
     * Each result object contains:
     * - success: boolean
     * - entity: the created entity (if success)
     * - error: error details (if failed)
     * - index: position in input array
     *
     * @example
     * const results = await pt.batchAdd('task', [
     *   { text: 'Task 1', completed: false },
     *   { text: 'Task 2', completed: false },
     *   { text: 'Task 3', completed: false }
     * ]);
     *
     * const successful = results.filter(r => r.success);
     * const failed = results.filter(r => !r.success);
     * console.log(`Created ${successful.length} tasks`);
     */
    batchAdd: async function(entityName, dataArray) {
      if (!entityName || typeof entityName !== 'string') {
        throw new Error('entityName must be a non-empty string');
      }
      if (!Array.isArray(dataArray) || dataArray.length === 0) {
        throw new Error('dataArray must be a non-empty array');
      }
      const response = await this.action('batch_add', {
        entity_name: entityName,
        items: dataArray
      });
      return response.result;
    },

    /**
     * Update multiple entities in a single request
     * @param {object[]} items - Array of edit item objects
     * @returns {Promise<object[]>} Array of result objects with success/conflict status
     *
     * Each item should have:
     * - id: entity ID (required)
     * - data: new data (required)
     * - merge: boolean (optional, default false)
     * - if_unchanged_since: ISO timestamp for optimistic locking (optional)
     *
     * Each result contains:
     * - success: boolean
     * - entity: updated entity (if success)
     * - conflict: boolean (if optimistic lock failed)
     * - currentEntity: current state (if conflict)
     *
     * @example
     * // Bulk status update with merge mode
     * const results = await pt.batchEdit([
     *   { id: 1, data: { completed: true }, merge: true },
     *   { id: 2, data: { completed: true }, merge: true },
     *   { id: 3, data: { completed: true }, merge: true }
     * ]);
     *
     * @example
     * // With optimistic locking
     * const tasks = await pt.list({ entityNames: ['task'] });
     * const results = await pt.batchEdit(
     *   tasks.map(t => ({
     *     id: t.id,
     *     data: { status: 'archived' },
     *     merge: true,
     *     if_unchanged_since: t.updated_at
     *   }))
     * );
     */
    batchEdit: async function(items) {
      if (!Array.isArray(items) || items.length === 0) {
        throw new Error('items must be a non-empty array');
      }
      for (const item of items) {
        if (!item.id || !item.data) {
          throw new Error('Each item must have id and data properties');
        }
      }
      const response = await this.action('batch_edit', { items: items });
      return response.result;
    },

    /**
     * Delete multiple entities in a single request
     * @param {number[]} ids - Array of entity IDs to delete
     * @returns {Promise<object[]>} Array of result objects with success status
     *
     * Each result contains:
     * - id: entity ID
     * - success: boolean
     * - error: error message (if failed)
     *
     * @example
     * const results = await pt.batchDelete([1, 2, 3, 4, 5]);
     *
     * const deleted = results.filter(r => r.success);
     * const failed = results.filter(r => !r.success);
     * console.log(`Deleted ${deleted.length} entities`);
     *
     * @example
     * // Delete completed tasks
     * const completed = await pt.list({
     *   entityNames: ['task'],
     *   filters: { completed: true }
     * });
     * const ids = completed.map(t => t.id);
     * await pt.batchDelete(ids);
     */
    batchDelete: async function(ids) {
      if (!Array.isArray(ids) || ids.length === 0) {
        throw new Error('ids must be a non-empty array');
      }
      const response = await this.action('batch_delete', { ids: ids });
      return response.result;
    },

    // ============================================================================
    // CHAT/COLLABORATION METHODS
    // ============================================================================

    /**
     * Get all members of the current chat (users and AI agents)
     * @returns {Promise<object[]>} Array of chat members
     *
     * Each member has:
     * - id: Member ID (user_id or agent_id)
     * - type: "user" or "agent"
     * - name: Display name (full name or agent name)
     * - first_name, last_name: Name parts (users only)
     * - email: Email address (users only)
     * - is_chat_owner: true if member created the chat
     * - is_logged_user: true if member is the current logged-in user
     *
     * @example
     * // Display all members
     * const members = await pt.getChatMembers();
     * members.forEach(member => {
     *   console.log(`${member.name} (${member.type})`);
     * });
     *
     * @example
     * // Filter by type
     * const members = await pt.getChatMembers();
     * const users = members.filter(m => m.type === 'user');
     * const agents = members.filter(m => m.type === 'agent');
     *
     * @example
     * // Task assignment dropdown (users only)
     * const members = await pt.getChatMembers();
     * const dropdown = members
     *   .filter(m => m.type === 'user')
     *   .map(m => `<option value="${m.id}">${m.name}</option>`)
     *   .join('');
     */
    getChatMembers: async function() {
      const response = await this.action('get_chat_members', {});
      return response.result.members;
    },

    /**
     * Get the role and permissions of the currently logged-in user
     * Returns null if the user is not authenticated or has no role assigned.
     *
     * @returns {Promise<object|null>} Role and permissions object, or null if not logged in
     *
     * Response structure (when logged in):
     * - role: Object with role details
     *   - id: Role UUID (string)
     *   - name: Role display name (e.g. "Admin", "Editor")
     *   - description: Role description
     *   - is_system_role: true if this is a built-in platform role
     * - permissions: Array of permission ID strings (e.g. ["view_documents", "manage_users"])
     *
     * @example
     * // Check if user has a specific permission
     * const userRole = await pt.getUserRole();
     * if (userRole && userRole.permissions.includes('manage_users')) {
     *   document.getElementById('adminPanel').style.display = 'block';
     * }
     *
     * @example
     * // Display the user's role name
     * const userRole = await pt.getUserRole();
     * if (userRole) {
     *   document.getElementById('roleLabel').textContent = userRole.role.name;
     * } else {
     *   document.getElementById('roleLabel').textContent = 'Guest';
     * }
     *
     * @example
     * // Gate UI sections based on role
     * const userRole = await pt.getUserRole();
     * const isAdmin = userRole?.role.name === 'Admin';
     * const canEdit = userRole?.permissions.includes('edit_content') ?? false;
     * document.querySelectorAll('.admin-only').forEach(el => {
     *   el.style.display = isAdmin ? '' : 'none';
     * });
     */
    getUserRole: async function() {
      const response = await this.action('get_user_role', {});
      return response.result;
    },

    /**
     * Who the current user is to this app, for rendering the right view.
     * The server enforces access on every call; never rely on this to hide data.
     *
     * @returns {Promise<object>} Access description:
     * - principalType: "owner" | "member" | "registered" | "guest" | "anonymous"
     * - role: the app role from the manifest (null when the app declares none)
     * - mode: "internal" (not through a link) | "full" | "role_view" | "sub_chat"
     * - llm: whether this user may use the AI here
     * - shareId: the link the user came through (null when internal)
     * - canInvite: app roles this user may give through invites
     * - user: { id, name, email } (email only when verified)
     *
     * @example
     * const access = await pt.getAccess();
     * if (access.role === 'manager') showManagerView(); else showClientView();
     */
    getAccess: async function() {
      const response = await this.action('get_access', {});
      return response.result;
    },

    /**
     * People on the link (share) of this app. The mode, audience and AI access
     * of a link are set by its owner in PrimeThink and cannot be changed here.
     */
    share: {
      /**
       * Invite people by email. The server checks the caller may invite and may
       * give the role (the manifest's can_invite).
       * @param {string[]} emails - Addresses to invite (at most 50)
       * @param {object} [options] - { role, shareId } (shareId only for members of a chat with several links)
       * @returns {Promise<{invited: object[], alreadyMembers: string[]}>}
       * @example
       * await pt.share.invite(['ana@example.com'], { role: 'client' });
       */
      invite: async function(emails, options) {
        var opts = options || {};
        var params = { emails: emails };
        if (opts.role) { params.role = opts.role; }
        if (opts.shareId) { params.share_id = opts.shareId; }
        const response = await window.pt.action('share_invite', params);
        return response.result;
      },

      /**
       * List the people on the link: everyone for the chat's members, the
       * people they invited for visitors.
       * @param {object} [options] - { shareId }
       * @returns {Promise<object[]>}
       */
      members: async function(options) {
        var opts = options || {};
        const response = await window.pt.action('share_members', opts.shareId ? { share_id: opts.shareId } : {});
        return response.result.members;
      },

      /**
       * Remove someone from the link (the owner: anyone; others: people they invited).
       * @param {number} memberId
       * @param {object} [options] - { shareId }
       */
      revoke: async function(memberId, options) {
        var opts = options || {};
        var params = { member_id: memberId };
        if (opts.shareId) { params.share_id = opts.shareId; }
        const response = await window.pt.action('share_revoke', params);
        return response.result;
      }
    },

    /**
     * Visitors who came through a link without signing in can confirm an email
     * to keep their conversation (it becomes a guest account).
     */
    auth: {
      _shareToken: function() {
        var match = /[?&]share=([0-9a-fA-F-]{36})/.exec(window.location.search || '');
        if (!match) { throw new Error('This page was not opened through a share link'); }
        return match[1];
      },

      _post: async function(path, body) {
        var response = await fetch('/api/v1/public/s/' + window.pt.auth._shareToken() + path, {
          method: 'POST',
          credentials: 'include',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body)
        });
        var data = await response.json().catch(function() { return {}; });
        if (!response.ok) {
          var error = new Error((data && data.detail && (data.detail.code || data.detail)) || 'Request failed');
          error.status = response.status;
          error.detail = data && data.detail;
          throw error;
        }
        return data;
      },

      /**
       * Email a 6-digit code to the address. After a few requests the server
       * answers with error.detail.code === 'CAPTCHA_REQUIRED': ask again with a
       * reCAPTCHA token (action "share_guest_code").
       * @param {string} email
       * @param {object} [options] - { recaptchaToken, recaptchaVersion ('v3' | 'v2') }
       */
      requestEmailCode: async function(email, options) {
        var opts = options || {};
        var body = { email: email };
        if (opts.recaptchaToken) {
          body.recaptcha_token = opts.recaptchaToken;
          body.recaptcha_version = opts.recaptchaVersion || 'v3';
        }
        return window.pt.auth._post('/guest/code', body);
      },

      /**
       * Check the code and turn this visitor into a guest (or into the account
       * the address already belongs to). Reload the app afterwards.
       * @param {string} email
       * @param {string} code
       * @param {object} [profile] - { firstName, lastName }
       * @returns {Promise<object>} the new session
       */
      verifyEmail: async function(email, code, profile) {
        var p = profile || {};
        return window.pt.auth._post('/guest/verify', {
          email: email, code: code, first_name: p.firstName, last_name: p.lastName
        });
      }
    },

    /**
     * Get all mentionable entities available in the chat
     * Returns users, virtual assistants, other chats, and tasks that can be mentioned.
     * Results are filtered based on the current user's permissions.
     *
     * @returns {Promise<object>} Object containing arrays of mentionable entities
     *
     * Response structure:
     * - users_mentions: Users that can be mentioned
     * - virtual_assistants_mentions: AI assistants that can be mentioned
     * - chats_mentions: Other chats that can be referenced
     * - tasks_mentions: Tasks that can be mentioned
     *
     * @example
     * const mentions = await pt.getAvailableMentions();
     *
     * // Build a mention picker
     * mentions.users_mentions.forEach(user => {
     *   console.log(`${user.mention_name} - ${user.display_name}`);
     * });
     *
     * @example
     * // Check what entities can be mentioned
     * const mentions = await pt.getAvailableMentions();
     * const canMentionUsers = mentions.users_mentions.length > 0;
     * const canMentionTasks = mentions.tasks_mentions.length > 0;
     */
    getAvailableMentions: async function() {
      const response = await this.action('available_mentions', {});
      return response.result;
    },

    /**
     * Add a message to the chat with optional files
     *
     * Supports two modes:
     * 1. Text-only: addMessage(message, options)
     * 2. With files: addMessage(formOrFormData, message, options)
     *
     * @param {string|HTMLFormElement|FormData} messageOrFormData - Message text (string) or form/FormData with files
     * @param {object|string} optionsOrMessage - Options object (for text-only) or message text (for files)
     * @param {object} options - Options object (only when using files mode)
     * @param {boolean} options.hidden - If true, hide the message from chat UI (default: false)
     * @param {boolean} options.awaitResponse - If true, wait for AI response (default: false)
     * @param {number} options.awaitResponseTimeout - Timeout in milliseconds when awaitResponse=true (default: 120000 = 2 minutes)
     * @param {string} options.folder - Target folder path for message attachments (e.g., 'reports/2024')
     * @returns {Promise<object>} The created message object
     *
     * @example
     * // Text-only message (backward compatible)
     * const result = await pt.addMessage('Hello, world!');
     * console.log('Message ID:', result.user_message.id);
     *
     * @example
     * // Text-only with options (backward compatible)
     * await pt.addMessage('Processing...', { hidden: true, awaitResponse: true });
     *
     * @example
     * // Message with files
     * const form = document.getElementById('uploadForm');
     * await pt.addMessage(form, 'Check out these files!');
     *
     * @example
     * // Files with message and options
     * const formData = new FormData();
     * formData.append('files', file1);
     * const result = await pt.addMessage(formData, 'Analyze this', { awaitResponse: true });
     * console.log('AI response:', result.ai_responses[0].message);
     *
     * @example
     * // Files only, no message text
     * await pt.addMessage(form, '');
     *
     * @example
     * // Message with files saved to a specific folder
     * await pt.addMessage(form, 'Monthly report', { folder: 'reports/january' });
     */
    addMessage: async function(messageOrFormData, optionsOrMessage = {}, options = {}) {
      if (!this.chatId || !this.csrfToken || !this.scopedToken) {
        throw new Error('PrimeThink library not initialized. Call pt.init() first.');
      }

      let message, formData, finalOptions;

      // Detect usage mode based on first parameter type
      if (typeof messageOrFormData === 'string') {
        // Mode 1: Text-only message (backward compatible)
        // addMessage('Hello', { hidden: true })
        message = messageOrFormData;
        finalOptions = optionsOrMessage;
        formData = null;

        if (!message) {
          throw new Error('message must be a non-empty string');
        }

        // Use JSON API for text-only messages
        const params = {
          message: message,
          hidden: finalOptions.hidden || false,
          await_response: finalOptions.awaitResponse || false
        };
        if (finalOptions.awaitResponse && finalOptions.awaitResponseTimeout) {
          params.await_response_timeout = finalOptions.awaitResponseTimeout;
        }
        if (finalOptions.folder) {
          params.folder = finalOptions.folder;
        }
        const response = await this.action('add_message', params);
        return response.result;

      } else if (messageOrFormData instanceof FormData || messageOrFormData instanceof HTMLFormElement) {
        // Mode 2: Message with files
        // addMessage(form, 'Check this out', { hidden: true })
        formData = messageOrFormData instanceof HTMLFormElement
          ? new FormData(messageOrFormData)
          : messageOrFormData;
        message = typeof optionsOrMessage === 'string' ? optionsOrMessage : '';
        finalOptions = options;

        // Build action data for multipart request
        const actionData = {
          action: 'add_message',
          params: {
            message: message,
            hidden: finalOptions.hidden || false,
            await_response: finalOptions.awaitResponse || false
          }
        };
        if (finalOptions.awaitResponse && finalOptions.awaitResponseTimeout) {
          actionData.params.await_response_timeout = finalOptions.awaitResponseTimeout;
        }
        if (finalOptions.folder) {
          actionData.params.folder = finalOptions.folder;
        }

        formData.append('action_data', JSON.stringify(actionData));

        try {
          const response = await this._liveFetch(this._getUrl(`/api/v1/live/${this.chatId}/action`), {
            method: 'POST',
            body: formData
          });

          const result = await response.json();

          if (!response.ok) {
            const errorMsg = result.error || result.detail || 'Failed to add message';
            throw new Error(errorMsg);
          }

          if (!result.success) {
            throw new Error(result.error || 'Failed to add message');
          }

          return result.result;
        } catch (error) {
          console.error('pt.addMessage error:', error);
          throw error;
        }

      } else {
        throw new Error('First argument must be a string (message) or HTMLFormElement/FormData (files)');
      }
    },

    /**
     * Upload files directly to chat as documents (without creating a message or triggering AI)
     * @param {HTMLFormElement|FormData} formOrFormData - Form element or FormData object containing files
     * @param {string} folder - Optional folder path to organize files (e.g., 'reports', 'images/2024'). Created automatically if it does not exist.
     * @param {string} documentName - Optional custom name for the uploaded file (useful for single file uploads)
     * @param {string} attachmentMode - Optional document status in the chat relationship. One of: 'archived', 'search', 'attached', 'context'. Defaults to 'archived'.
     * @returns {Promise<object>} Upload result with success status, message, folder, and documents array
     *
     * Use this method when you want to upload files directly to the chat without:
     * - Creating a user message
     * - Triggering AI processing
     * - Notifying other chat members
     *
     * The files are saved as documents and can be accessed through the chat's document system.
     * If documentName is not provided, the original filename is used.
     *
     * attachmentMode controls the document's role in the chat (DocumentInChatStatus):
     * - 'archived'  (default): stored; not actively used by AI, but readable via agent tools
     * - 'search':   indexed in the vector database for semantic search / RAG retrieval
     * - 'attached': attached as media directly to the LLM call
     * - 'context':  entire document text injected into the LLM context on every call
     *
     * It also decides whether text is extracted at upload: 'archived' stores the
     * file only (plain-text files keep their own text), so a PDF / DOCX has no text
     * until something reads it. pt.getDocumentText() then starts the extraction and
     * answers { status: 'processing' } until the text is there; pt.waitForDocumentText()
     * does the polling for you. 'context' extracts the text at upload; 'attached' does
     * too unless the model reads the file natively (images, PDFs on a PDF-native model);
     * 'search' also chunks and indexes it.
     *
     * @example
     * // Upload files to the default chat folder
     * const form = document.getElementById('uploadForm');
     * const result = await pt.uploadFiles(form);
     * console.log(`Uploaded ${result.documents.length} files`);
     * result.documents.forEach(doc => console.log(doc.name, doc.id));
     *
     * @example
     * // Upload files to a specific folder
     * const fileInput = document.getElementById('fileInput');
     * const formData = new FormData();
     * for (const file of fileInput.files) {
     *   formData.append('files', file);
     * }
     * const result = await pt.uploadFiles(formData, 'reports/monthly');
     * console.log(`Files uploaded to: ${result.folder}`);
     *
     * @example
     * // Upload a single file with a custom name
     * const formData = new FormData();
     * formData.append('files', myFile);
     * const result = await pt.uploadFiles(formData, 'documents', 'my-custom-name.pdf');
     *
     * @example
     * // Upload and get document IDs for later use
     * const result = await pt.uploadFiles(form, 'images/2024');
     * const docIds = result.documents.map(doc => doc.id);
     * await pt.searchDocuments('keyword', 'DOCUMENTS_ONLY', docIds);
     *
     * @example
     * // Upload a file and make it immediately searchable by AI
     * const formData = new FormData();
     * formData.append('files', myFile);
     * const result = await pt.uploadFiles(formData, 'knowledge-base', null, 'search');
     */
    uploadFiles: async function(formOrFormData, folder = null, documentName = null, attachmentMode = null) {
      if (!this.chatId || !this.csrfToken || !this.scopedToken) {
        throw new Error('PrimeThink library not initialized. Call pt.init() first.');
      }

      let formData;
      if (formOrFormData instanceof FormData) {
        formData = formOrFormData;
      } else if (formOrFormData instanceof HTMLFormElement) {
        formData = new FormData(formOrFormData);
      } else {
        throw new Error('First argument must be an HTMLFormElement or FormData object');
      }

      // Build action data
      const actionData = {
        action: 'upload_files',
        params: {}
      };

      // Add folder if provided
      if (folder) {
        actionData.params.folder = folder;
      }

      // Add document_name if provided
      if (documentName) {
        actionData.params.document_name = documentName;
      }

      // Validate and set attachment_mode (default: 'archived')
      const ALLOWED_ATTACHMENT_MODES = ['archived', 'search', 'attached', 'context'];
      const validatedAttachmentMode = ALLOWED_ATTACHMENT_MODES.includes(attachmentMode) ? attachmentMode : 'archived';
      actionData.params.attachment_mode = validatedAttachmentMode;

      // Add action_data as JSON string
      formData.append('action_data', JSON.stringify(actionData));

      try {
        const response = await this._liveFetch(this._getUrl(`/api/v1/live/${this.chatId}/action`), {
          method: 'POST',
          body: formData
        });

        const result = await response.json();

        if (!response.ok) {
          const errorMsg = result.error || result.detail || 'Upload failed';
          throw new Error(errorMsg);
        }

        if (!result.success) {
          throw new Error(result.error || 'Upload failed');
        }

        return result.result;
      } catch (error) {
        console.error('pt.uploadFiles error:', error);
        throw error;
      }
    },

    // ============================================================================
    // NOTIFICATION METHODS
    // ============================================================================

    /**
     * Send a push notification to a specific user in the chat
     * @param {number} userId - The ID of the user to notify
     * @param {string} title - Notification title
     * @param {string} text - Notification message text
     * @param {object} [options] - Optional settings
     * @param {string} [options.emailBody] - Extended content for email delivery (sent async via digest email)
     * @returns {Promise<object>} Result with success status
     *
     * @example
     * // Send notification to a user
     * const members = await pt.getChatMembers();
     * const user = members.find(m => m.email === 'john@example.com');
     * await pt.sendNotification(user.id, 'Task Assigned', 'You have a new task');
     *
     * @example
     * // Notify with extended email content
     * await pt.sendNotification(123, 'Meeting Reminder', 'Team meeting in 15 minutes', {
     *   emailBody: 'Please join the meeting at https://meet.example.com/abc. Agenda: Q1 Review.'
     * });
     */
    sendNotification: async function(userId, title, text, options = {}) {
      if (!userId || typeof userId !== 'number') {
        throw new Error('userId must be a valid number');
      }
      if (!title || typeof title !== 'string') {
        throw new Error('title must be a non-empty string');
      }
      if (!text || typeof text !== 'string') {
        throw new Error('text must be a non-empty string');
      }

      const params = {
        user_id: userId,
        notification_title: title,
        notification_text: text
      };

      if (options.emailBody !== undefined) {
        if (typeof options.emailBody !== 'string') {
          throw new Error('emailBody must be a string');
        }
        params.email_body = options.emailBody;
      }

      const response = await this.action('send_push_notification_to_user', params);
      return response.result;
    },

    /**
     * Send notifications to multiple users in the chat.
     * Can target specific users by ID, or broadcast to all chat members (excluding the caller).
     *
     * @param {string} title - Notification title
     * @param {string} text - Notification message text
     * @param {object} [options] - Optional settings
     * @param {number[]} [options.userIds] - Specific user IDs to notify. If omitted, notifies all chat members except the caller.
     * @param {boolean} [options.sendPush=true] - Whether to send a push notification via FCM
     * @param {string} [options.emailBody] - Extended content for email delivery (sent async via digest email)
     * @returns {Promise<object>} Result with sent_count, target_user_ids, skipped_user_ids, failed_user_ids
     *
     * @example
     * // Broadcast to all users in the chat
     * const result = await pt.sendNotificationToUsers('System Update', 'Maintenance at 10 PM');
     * console.log(`Notified ${result.sent_count} users`);
     *
     * @example
     * // Notify specific users
     * const members = await pt.getChatMembers();
     * const userIds = members.filter(m => m.role === 'admin').map(m => m.id);
     * await pt.sendNotificationToUsers('Admin Alert', 'New report available', { userIds });
     *
     * @example
     * // In-app only (no push notification)
     * await pt.sendNotificationToUsers('FYI', 'Document updated', { sendPush: false });
     *
     * @example
     * // With extended email content
     * await pt.sendNotificationToUsers('Report Ready', 'Your weekly report is available', {
     *   emailBody: 'Click here to view the full report: https://example.com/reports/123'
     * });
     */
    sendNotificationToUsers: async function(title, text, options = {}) {
      if (!title || typeof title !== 'string') {
        throw new Error('title must be a non-empty string');
      }
      if (!text || typeof text !== 'string') {
        throw new Error('text must be a non-empty string');
      }
      if (options.userIds !== undefined && !Array.isArray(options.userIds)) {
        throw new Error('options.userIds must be an array of numbers');
      }

      const params = {
        notification_title: title,
        notification_text: text
      };

      if (options.userIds !== undefined) {
        params.user_ids = options.userIds;
      }
      if (options.sendPush !== undefined) {
        params.send_push = options.sendPush;
      }
      if (options.emailBody !== undefined) {
        if (typeof options.emailBody !== 'string') {
          throw new Error('emailBody must be a string');
        }
        params.email_body = options.emailBody;
      }

      const response = await this.action('send_notification_to_users', params);
      return response.result;
    },

    /**
     * Get the text content of a chat message by its ID
     * Returns the message text as a string.
     *
     * @param {number} messageId - The ID of the chat message
     * @returns {Promise<string>} The message text content (empty string if not found)
     *
     * @example
     * // Get message text
     * const text = await pt.getMessageText(12345);
     * console.log('Message:', text);
     *
     * @example
     * // Display message in UI
     * const messageId = 67890;
     * const content = await pt.getMessageText(messageId);
     * document.getElementById('messageDisplay').textContent = content;
     *
     * @example
     * // Copy message to clipboard
     * const msgText = await pt.getMessageText(111);
     * await navigator.clipboard.writeText(msgText);
     * alert('Message copied to clipboard!');
     */
    getMessageText: async function(messageId) {
      if (!messageId || typeof messageId !== 'number') {
        throw new Error('messageId must be a valid number');
      }

      const response = await this.action('get_message_text', {
        message_id: messageId
      });

      return response.result;
    },

    // ============================================================================
    // DOCUMENT METHODS
    // ============================================================================

    /**
     * Search across documents and collections using semantic RAG search
     * @param {string} query - Natural language search query
     * @param {string} scope - Search scope: 'ALL', 'DOCUMENTS_ONLY', or 'COLLECTIONS_ONLY' (default: 'ALL')
     * @param {number[]} documentIds - Optional array of document IDs to limit the search scope
     * @param {object} options - Optional search options
     * @param {string} options.format - 'xml' (default: one XML string for an LLM prompt) or
     *   'json' (a ranked list of hits a UI can render, paged with offset / next_offset)
     * @param {number} options.topK - Hits to return, 1-50 (default: the user's RAG setting)
     * @param {number} options.offset - JSON only: skip this many hits (offset + topK <= 200)
     * @param {number} options.scoreThreshold - Minimum similarity 0-1 (default: the user's RAG setting)
     * @param {string} options.dedup - 'document' (default: the best chunk of each document) or
     *   'none' (every matching chunk, several per document)
     * @returns {Promise<object>} Search results with matching content
     *
     * @example
     * // Structured hits for a results list, 20 per page
     * const page1 = await pt.searchDocuments('refund policy', 'ALL', null, { format: 'json', topK: 20 });
     * page1.results.forEach(h => console.log(h.document_id, h.document_name, h.score, h.text));
     * if (page1.next_offset !== null) {
     *   const page2 = await pt.searchDocuments('refund policy', 'ALL', null,
     *     { format: 'json', topK: 20, offset: page1.next_offset });
     * }
     *
     * @example
     * // Search everything
     * const results = await pt.searchDocuments('quarterly financial results');
     *
     * @example
     * // Search only documents
     * const docs = await pt.searchDocuments('project requirements', 'DOCUMENTS_ONLY');
     *
     * @example
     * // Search only collections
     * const collections = await pt.searchDocuments('company policies', 'COLLECTIONS_ONLY');
     *
     * @example
     * // Search specific documents only
     * const specific = await pt.searchDocuments('budget analysis', 'DOCUMENTS_ONLY', [156, 157, 158]);
     *
     * @example
     * // Search documents in a folder
     * const folder = await pt.listDirectory('/reports');
     * const docIds = folder.entries.filter(e => e.type === 'file').map(e => e.id);
     * const results = await pt.searchDocuments('revenue', 'DOCUMENTS_ONLY', docIds);
     */
    searchDocuments: async function(query, scope = 'ALL', documentIds = null, options = {}) {
      if (!query || typeof query !== 'string') {
        throw new Error('query must be a non-empty string');
      }

      const validScopes = ['ALL', 'DOCUMENTS_ONLY', 'COLLECTIONS_ONLY'];
      if (!validScopes.includes(scope)) {
        throw new Error(`scope must be one of: ${validScopes.join(', ')}`);
      }

      const params = {
        search_query: query,
        what_to_search: scope
      };

      if (documentIds && Array.isArray(documentIds)) {
        params.document_ids = documentIds;
      }

      const opts = options || {};
      if (opts.format !== undefined) params.format = opts.format;
      if (opts.topK !== undefined) params.top_k = opts.topK;
      if (opts.offset !== undefined) params.offset = opts.offset;
      if (opts.scoreThreshold !== undefined) params.score_threshold = opts.scoreThreshold;
      if (opts.dedup !== undefined) params.dedup = opts.dedup;

      const response = await this.action('rag_search_documents_and_collections', params);

      return response.result;
    },

    /**
     * Retrieve text content from a document
     * @param {number} docId - Document ID
     * @param {object} options - Optional parameters
     * @param {number} options.from - Starting character index (default: 0)
     * @param {number} options.to - Ending character index (default: null for full text)
     * @returns {Promise<object>} Document text and metadata
     *
     * Possible answers:
     * - { document_id, text, full_text: true }                 the text (or { from_index, to_index, text } for a slice)
     * - { document_id, status: 'processing', text: null, message, retry_after_ms }
     *     NOT final: the text is being extracted; ask again after retry_after_ms.
     *     A file uploaded with attachmentMode 'archived' (the default) is stored without
     *     extraction, so the FIRST read of a PDF / DOCX starts it and answers this.
     * - { document_id, status: 'Error', text: null, message: 'Text extraction failed' }
     *     final: the extraction failed (e.g. an unsupported or corrupt file)
     * - { document_id, text: null, message: 'Document text not available' }
     *     final: the document has no text (an image, a scan with no readable text)
     *
     * pt.waitForDocumentText() polls the 'processing' answer for you.
     * Rejects (403) when the document is not in this chat.
     *
     * @example
     * // Get full document text
     * const doc = await pt.getDocumentText(123);
     * if (doc.status === 'processing') {
     *   // retry after doc.retry_after_ms, or use pt.waitForDocumentText(123)
     * } else {
     *   console.log(doc.text);   // null when the document has no text
     * }
     *
     * @example
     * // Get first 1000 characters
     * const preview = await pt.getDocumentText(123, { from: 0, to: 1000 });
     *
     * @example
     * // Get text from character 500 onwards
     * const partial = await pt.getDocumentText(123, { from: 500 });
     */
    getDocumentText: async function(docId, options = {}) {
      if (!docId || typeof docId !== 'number') {
        throw new Error('docId must be a valid number');
      }

      const params = {
        document_id: docId
      };

      if (options.from !== undefined) {
        params.from_character_index = options.from;
      }
      if (options.to !== undefined) {
        params.to_character_index = options.to;
      }

      const response = await this.action('get_document_text', params);
      return response.result;
    },

    /**
     * Wait until a document's text can be read, then return it
     *
     * Polls pt.getDocumentText() while it answers { status: 'processing' } (the
     * extraction of an 'archived' file starts on the first read). Resolves with the
     * final answer: { text, full_text: true } when there is text, or { text: null, ... }
     * when the document has none. Rejects when the extraction failed (status 'Error')
     * or on timeout.
     *
     * @param {number} docId - Document ID
     * @param {object} options - Optional configuration
     * @param {number} options.timeout - Timeout in milliseconds (default: 120000 = 2 minutes)
     * @param {number} options.interval - Poll interval in ms when the server gives none (default: 3000)
     * @returns {Promise<object>} The final getDocumentText() answer
     *
     * @example
     * const result = await pt.uploadFiles(form, 'patents');   // archived by default
     * const doc = result.documents[0];
     * const { text } = await pt.waitForDocumentText(doc.id, { timeout: 60000 });
     * if (text === null) showMessage(`${doc.name} has no readable text`);
     */
    waitForDocumentText: async function(docId, options = {}) {
      if (!docId || typeof docId !== 'number') {
        throw new Error('docId must be a valid number');
      }
      const timeout = options.timeout || 120000;
      const interval = options.interval || 3000;
      const deadline = Date.now() + timeout;
      const MIN_READ_MS = 50;  // below this, no read can finish before the deadline
      const timeoutError = function() {
        return new Error('Timeout waiting for the text of document ' + docId);
      };

      while (true) {
        // Bound each read by the time left, so a stalled request cannot keep the
        // promise pending past the deadline.
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          throw timeoutError();
        }
        let timer = null;
        let result;
        try {
          result = await Promise.race([
            this.getDocumentText(docId),
            new Promise(function(_, reject) {
              timer = setTimeout(function() { reject(timeoutError()); }, remaining);
            }),
          ]);
        } finally {
          clearTimeout(timer);
        }
        if (result && result.status === 'Error') {
          throw new Error('Text extraction failed for document ' + docId);
        }
        if (!result || result.status !== 'processing') {
          return result;
        }
        // Never sleep past the deadline: when the server asks for a longer wait than
        // the time left, sleep half of what is left so one more read still fits.
        const left = deadline - Date.now();
        if (left < MIN_READ_MS) {
          throw timeoutError();
        }
        const wait = Math.min(result.retry_after_ms || interval, Math.floor(left / 2));
        await new Promise(function(r) { setTimeout(r, wait); });
      }
    },

    /**
     * Change a document's role in this chat (its attachment mode)
     *
     * Raising the role runs only the processing it is missing: 'context' extracts the
     * text, 'attached' does too unless the model reads the file natively (images, PDFs
     * on a PDF-native model), 'search' also chunks and indexes it. Lowering it undoes
     * nothing.
     * Needs the right to edit the chat's documents (rejects with 403 otherwise) and
     * rejects with 404 when the document is not in this chat.
     *
     * @param {number} docId - Document ID
     * @param {string} status - One of: 'archived', 'search', 'attached', 'context'
     * @returns {Promise<object>} { document_id, document_status }
     *
     * @example
     * // Make an uploaded file searchable by the chat's agent
     * await pt.setDocumentStatus(doc.id, 'search');
     */
    setDocumentStatus: async function(docId, status) {
      if (!docId || typeof docId !== 'number') {
        throw new Error('docId must be a valid number');
      }
      const ALLOWED_STATUSES = ['archived', 'search', 'attached', 'context'];
      if (!ALLOWED_STATUSES.includes(status)) {
        throw new Error('status must be one of: ' + ALLOWED_STATUSES.join(', '));
      }
      const response = await this.action('set_document_status', { document_id: docId, status: status });
      return response.result;
    },

    /**
     * Save content as a document in the chat
     * @param {string} filename - Filename WITH extension and WITHOUT any folder path (e.g., 'report.pdf').
     *                            A filename containing '/' or '\\' is rejected (INVALID_DOCUMENT_FILENAME);
     *                            put the destination path in the `folder` argument instead.
     * @param {string} format - Document format: 'TXT', 'MD', 'HTML', 'DOCX', 'PDF', 'CSV', 'XLSX', 'CUSTOM'
     * @param {string} mimetype - MIME type (e.g., 'text/plain', 'application/pdf')
     * @param {string} content - Document content
     * @param {string} folder - Optional destination folder path (e.g., 'specs', 'specs/diagram', 'exports/monthly',
     *                          or a special root such as '@public' / '@liveapp'). Nested folders are created
     *                          automatically when missing.
     * @param {string} attachmentMode - Optional document status in the chat relationship. One of: 'archived', 'search', 'attached', 'context'. Defaults to 'archived'.
     * @returns {Promise<object>} Result with success status, filename, and documents array
     * @throws {Error} If filename is not a basename (contains a folder separator, is '.'/'..',
     *                 is an absolute path, or is empty/whitespace-only)
     *
     * Filename vs folder:
     * - filename is a BASENAME: 'flow.mmd'
     * - folder is the destination path: 'specs/diagram'
     * - pt.saveDocument('specs/diagram/flow.mmd', ...) is REJECTED — it is not split for you,
     *   because silently converting a name into a path would hide malformed or unsafe input.
     *
     * Format guidelines:
     * - TXT: Plain text (no Markdown)
     * - MD: Markdown text
     * - HTML: HTML content (not Markdown)
     * - DOCX: Use Markdown text (will be converted)
     * - PDF: Use Markdown text (will be converted)
     * - CSV: Plain CSV format
     * - XLSX: Plain CSV format (will be converted)
     * - CUSTOM: Any non-binary plain text format
     *
     * attachmentMode controls the document's role in the chat (DocumentInChatStatus):
     * - 'archived'  (default): stored; not actively used by AI, but readable via agent tools
     * - 'search':   indexed in the vector database for semantic search / RAG retrieval
     * - 'attached': attached as media directly to the LLM call
     * - 'context':  entire document text injected into the LLM context on every call
     *
     * It also decides whether text is extracted at upload: 'archived' stores the
     * file only (plain-text files keep their own text), so a PDF / DOCX has no text
     * until something reads it. pt.getDocumentText() then starts the extraction and
     * answers { status: 'processing' } until the text is there; pt.waitForDocumentText()
     * does the polling for you. 'context' extracts the text at upload; 'attached' does
     * too unless the model reads the file natively (images, PDFs on a PDF-native model);
     * 'search' also chunks and indexes it.
     *
     * @example
     * // Save plain text
     * await pt.saveDocument('notes.txt', 'TXT', 'text/plain', 'Meeting notes here...');
     *
     * @example
     * // Save Markdown
     * await pt.saveDocument('report.md', 'MD', 'text/markdown', '# Report\n\nContent...');
     *
     * @example
     * // Save as PDF (using Markdown)
     * await pt.saveDocument(
     *   'invoice.pdf',
     *   'PDF',
     *   'application/pdf',
     *   '# Invoice #12345\n\n**Total:** $1,250.00'
     * );
     *
     * @example
     * // Save CSV data
     * await pt.saveDocument(
     *   'data.csv',
     *   'CSV',
     *   'text/csv',
     *   'Name,Email,Age\nJohn,john@example.com,30'
     * );
     *
     * @example
     * // Save to a specific folder (missing folders are created automatically)
     * await pt.saveDocument(
     *   'monthly-report.pdf',
     *   'PDF',
     *   'application/pdf',
     *   '# Report\n\nContent...',
     *   'reports/2025/Q1'
     * );
     *
     * @example
     * // Nested folders: pass the basename and the folder separately
     * await pt.saveDocument(
     *   'flow.mmd',
     *   'CUSTOM',
     *   'text/plain',
     *   'graph TD; A-->B;',
     *   'specs/diagram'
     * );
     *
     * @example
     * // WRONG - throws INVALID_DOCUMENT_FILENAME, creates nothing
     * // await pt.saveDocument('specs/diagram/flow.mmd', 'CUSTOM', 'text/plain', content);
     *
     * @example
     * // Save a document and make it immediately searchable by AI
     * await pt.saveDocument(
     *   'knowledge.md',
     *   'MD',
     *   'text/markdown',
     *   '# Knowledge Base\n\nImportant context...',
     *   'knowledge',
     *   'search'
     * );
     */
    saveDocument: async function(filename, format, mimetype, content, folder = null, attachmentMode = null) {
      if (!filename || typeof filename !== 'string') {
        throw new Error('filename must be a non-empty string');
      }
      // filename is a basename, never a path: mirror the server-side
      // INVALID_DOCUMENT_FILENAME rule so a Live App gets the error immediately
      // instead of a round trip. The name is never split into folder + basename
      // here either — the caller must pass the destination in `folder`.
      const trimmedFilename = filename.trim();
      const INVALID_FILENAME_MESSAGE = 'filename must be a basename without folder separators; ' +
        'pass the destination path using the folder parameter';
      if (
        !trimmedFilename ||
        trimmedFilename.includes('/') ||
        trimmedFilename.includes('\\') ||
        trimmedFilename === '.' ||
        trimmedFilename === '..' ||
        /^[A-Za-z]:/.test(trimmedFilename) ||
        // Unicode control characters (category Cc): C0, DEL and C1 — the same
        // set the server rejects in document_filename_utils._is_control.
        // eslint-disable-next-line no-control-regex
        /[\x00-\x1f\x7f-\x9f]/.test(trimmedFilename)
      ) {
        throw new Error(`INVALID_DOCUMENT_FILENAME: ${INVALID_FILENAME_MESSAGE}`);
      }
      if (!format || typeof format !== 'string') {
        throw new Error('format must be a non-empty string');
      }
      if (!mimetype || typeof mimetype !== 'string') {
        throw new Error('mimetype must be a non-empty string');
      }
      if (!content || typeof content !== 'string') {
        throw new Error('content must be a non-empty string');
      }

      const validFormats = ['TXT', 'MD', 'HTML', 'DOCX', 'PDF', 'CSV', 'XLSX', 'CUSTOM'];
      if (!validFormats.includes(format)) {
        throw new Error(`format must be one of: ${validFormats.join(', ')}`);
      }

      const params = {
        filename: trimmedFilename,
        format: format,
        mimetype: mimetype,
        content: content
      };

      if (folder) {
        params.folder = folder;
      }

      // Validate and set attachment_mode (default: 'archived')
      const ALLOWED_ATTACHMENT_MODES = ['archived', 'search', 'attached', 'context'];
      params.attachment_mode = ALLOWED_ATTACHMENT_MODES.includes(attachmentMode) ? attachmentMode : 'archived';

      const response = await this.action('save_document', params);

      return response.result;
    },

    /**
     * List contents of a directory path in the chat's document structure
     * Similar to Unix ls command, operates on virtual folder hierarchy of documents.
     *
     * @param {string} path - Path to list (e.g., '/', '/reports', '/reports/2024')
     * @returns {Promise<object>} Directory listing with path and entries
     *
     * Response structure:
     * - path: The requested path
     * - entries: Array of directory and file entries
     *
     * Each entry contains:
     * - type: 'dir' or 'file'
     * - id: Entry ID
     * - name: Display name
     * - custom_name: Custom display name (files only)
     * - status: Chat role of the document (files only — DocumentInChatStatus: 'archived', 'search', 'attached', 'context')
     * - has_children: Boolean indicating if directory has children (dirs only)
     * - path: Full path string
     *
     * @example
     * // List root directory
     * const root = await pt.listDirectory('/');
     * console.log('Folders:', root.entries.filter(e => e.type === 'dir'));
     *
     * @example
     * // List specific folder
     * const reports = await pt.listDirectory('/reports');
     * const files = reports.entries.filter(e => e.type === 'file');
     *
     * @example
     * // Build file browser
     * async function browse(path) {
     *   const contents = await pt.listDirectory(path);
     *   contents.entries.forEach(entry => {
     *     const icon = entry.type === 'dir' ? '📁' : '📄';
     *     console.log(`${icon} ${entry.name}`);
     *   });
     * }
     */
    listDirectory: async function(path) {
      if (!path || typeof path !== 'string') {
        throw new Error('path must be a non-empty string');
      }

      const response = await this.action('list_directory', { path: path });
      return response.result;
    },

    /**
     * Check the processing/availability status of a document
     *
     * @param {number} docId - Document ID to check
     * @returns {Promise<object>} { document_id, document_status, text_available, processing }
     *
     * Possible status values (DocumentStatus):
     * - 'Added':     File uploaded; original file present, no text extracted yet
     * - 'Loaded':    Text has been extracted from the file
     * - 'Processed': Chunks created (for documents that need vector indexing)
     * - 'Ready':     Processed as far as its role in the chat needs (see below)
     * - 'Error':     Error during extraction or indexing
     *
     * 'Ready' does not mean "has text": an 'archived' file is Ready once stored.
     * - text_available: true when the extracted text is there to read
     * - processing: how far the pipeline has been asked to go for the file:
     *   'none' (stored only), 'text' (text extracted) or 'full' (also chunked and
     *   indexed); null for documents outside that model (e.g. URL documents)
     *
     * Rejects (HTTP 404) when the document is not visible in this chat: its own
     * documents, its workspace's and those of collections attached to it.
     *
     * @example
     * const status = await pt.getDocumentStatus(156);
     * if (status.text_available) {
     *   const { text } = await pt.getDocumentText(156);
     * }
     *
     * @example
     * // Poll until document is ready
     * async function waitForDocument(docId) {
     *   while (true) {
     *     const status = await pt.getDocumentStatus(docId);
     *     if (status.document_status === 'Ready') return true;
     *     if (status.document_status === 'Error') throw new Error('Processing failed');
     *     await new Promise(r => setTimeout(r, 2000));
     *   }
     * }
     */
    getDocumentStatus: async function(docId) {
      if (!docId) {
        throw new Error('docId is required');
      }

      const response = await this.action('document_status', { document_id: docId });
      return response.result;
    },

    /**
     * Delete documents from the chat (bulk delete)
     * Only deletes documents owned by the current user.
     *
     * @param {number[]} documentIds - Array of document IDs to delete
     * @returns {Promise<object>} Result with document_ids and deleted status
     *
     * @example
     * // Delete multiple documents
     * await pt.deleteDocuments([156, 157, 158]);
     *
     * @example
     * // Delete with confirmation
     * async function deleteSelected(docIds) {
     *   if (!confirm(`Delete ${docIds.length} documents?`)) return;
     *   await pt.deleteDocuments(docIds);
     *   await refreshList();
     * }
     */
    deleteDocuments: async function(documentIds) {
      if (!Array.isArray(documentIds) || documentIds.length === 0) {
        throw new Error('documentIds must be a non-empty array');
      }

      const response = await this.action('delete_documents', { document_ids: documentIds });
      return response.result;
    },

    /**
     * Download one or more documents
     * Single documents download directly; multiple documents download as ZIP.
     *
     * @param {number[]} documentIds - Array of document IDs to download
     * @param {boolean} asZip - Force ZIP output even for single file (default: false)
     * @returns {Promise<void>} Triggers file download in browser
     *
     * @example
     * // Download single document
     * await pt.downloadDocuments([156]);
     *
     * @example
     * // Download multiple as ZIP
     * await pt.downloadDocuments([156, 157, 158], true);
     *
     * @example
     * // Download selected documents
     * const selected = getSelectedDocumentIds();
     * await pt.downloadDocuments(selected, selected.length > 1);
     */
    downloadDocuments: async function(documentIds, asZip = false) {
      if (!Array.isArray(documentIds) || documentIds.length === 0) {
        throw new Error('documentIds must be a non-empty array');
      }

      if (documentIds.length > 1 && !asZip) {
        asZip = true; // Auto-enable ZIP for multiple files
      }

      // Build URL with query parameters
      const params = new URLSearchParams();
      documentIds.forEach(id => params.append('document_ids', id));
      if (asZip) {
        params.append('as_zip', 'true');
      }

      // Use fetch to get the file with auth headers, then trigger download
      // FormData, not JSON: /action takes `action_data` as a Form field
      // (routes.py execute_action), so the JSON body this used to send was
      // rejected with a validation error before authentication was even
      // considered. Pre-existing, fixed here because the call site moved.
      const downloadForm = new FormData();
      downloadForm.append('action_data', JSON.stringify({
        action: 'download_documents',
        params: {
          document_ids: documentIds,
          as_zip: asZip
        }
      }));

      const response = await this._liveFetch(this._getUrl(`/api/v1/live/${this.chatId}/action`), {
        method: 'POST',
        body: downloadForm
      });

      if (!response.ok) {
        const error = await response.json();
        throw new Error(error.detail || error.error || 'Download failed');
      }

      // Get filename from Content-Disposition header
      const contentDisposition = response.headers.get('Content-Disposition');
      let filename = 'download';
      if (contentDisposition) {
        const match = contentDisposition.match(/filename="?([^";\n]+)"?/);
        if (match) {
          filename = match[1];
        }
      }

      // Create blob and trigger download
      const blob = await response.blob();
      const url = window.URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      window.URL.revokeObjectURL(url);
      document.body.removeChild(a);
    },

    /**
     * Get all collections associated with the chat
     *
     * @returns {Promise<object[]>} Array of collection objects
     *
     * Each collection contains:
     * - id: Collection ID
     * - name: Collection name
     * - description: Collection description
     * - uuid: Collection UUID
     * - created_at: Creation timestamp
     * - last_updated_at: Last update timestamp
     * - tags: Array of tag objects
     * - status: Collection status
     * - public: Whether collection is public
     * - indexed: Whether the collection is indexed for search (boolean)
     * - extra: Optional JSON object with custom metadata (null if not set)
     *
     * @example
     * const collections = await pt.listCollections();
     * collections.forEach(col => {
     *   console.log(`${col.name}: ${col.description}`);
     * });
     *
     * @example
     * // Build collection selector
     * const collections = await pt.listCollections();
     * const options = collections.map(c =>
     *   `<option value="${c.id}">${c.name}</option>`
     * ).join('');
     *
     * @example
     * // Filter to only indexed collections (searchable)
     * const collections = await pt.listCollections();
     * const searchable = collections.filter(c => c.indexed);
     * console.log(`${searchable.length} collections available for search`);
     *
     * @example
     * // Access custom metadata
     * const collections = await pt.listCollections();
     * collections.forEach(col => {
     *   if (col.extra) {
     *     console.log(`${col.name} metadata:`, col.extra);
     *   }
     * });
     */
    listCollections: async function() {
      const response = await this.action('list_collections', {});
      return response.result;
    },

    /**
     * Get documents within specified collections
     * Returns documents grouped by collection ID, sorted by name.
     *
     * Without `limit`, every document of each collection is returned: the SDK
     * pages through `pt.listCollectionDocuments()` 1000 documents at a time, so
     * a large collection costs several requests. With `limit`, one request
     * returns at most `limit` documents per collection (1-1000), the first by
     * name. For filtering, sorting or "load more" lists, page through a single
     * collection with `pt.listCollectionDocuments()` instead.
     *
     * @param {number[]} collectionIds - Array of collection IDs
     * @param {object} [options]
     * @param {number} [options.limit] - Max documents per collection, 1-1000 (default: all of them)
     * @returns {Promise<object>} Object keyed by collection ID (as strings) with document arrays
     *
     * @example
     * const docs = await pt.getDocumentsInCollections([10, 15]);
     *
     * // Access documents by collection
     * const col10Docs = docs['10'];
     * const col15Docs = docs['15'];
     *
     * @example
     * // Flatten all documents
     * const docs = await pt.getDocumentsInCollections([10, 15, 20]);
     * const allDocs = Object.values(docs).flat();
     * console.log(`Total documents: ${allDocs.length}`);
     *
     * @example
     * // Display documents by collection
     * const collections = await pt.listCollections();
     * const docs = await pt.getDocumentsInCollections(collections.map(c => c.id));
     *
     * collections.forEach(col => {
     *   console.log(`\n${col.name}:`);
     *   docs[col.id.toString()].forEach(doc => {
     *     console.log(`  - ${doc.name}`);
     *   });
     * });
     */
    getDocumentsInCollections: async function(collectionIds, options = {}) {
      options = options || {};
      if (!Array.isArray(collectionIds) || collectionIds.length === 0) {
        throw new Error('collectionIds must be a non-empty array');
      }

      if (options.limit != null) {
        const response = await this.action('documents_in_collections', {
          collection_ids: collectionIds,
          limit: options.limit
        });
        return response.result;
      }

      // No limit: page through each collection so no single response has to
      // hold a whole (possibly huge) collection.
      const pageSize = 1000;
      const fetchAll = async (collectionId) => {
        const documents = [];
        let key = String(collectionId);
        let offset = 0;
        while (true) {
          const page = await this.listCollectionDocuments(collectionId, { limit: pageSize, offset });
          if (page.collection_id != null) key = String(page.collection_id);
          documents.push(...page.documents);
          const next = page.pagination ? page.pagination.next_offset : null;
          // Stop on the last page, and on a next_offset that does not move
          // forward so a bad response can never loop forever.
          if (next == null || next <= offset) break;
          offset = next;
        }
        return [key, documents];
      };
      const uniqueIds = Array.from(new Set(collectionIds));
      const entries = await Promise.all(uniqueIds.map(fetchAll));
      const result = {};
      for (const [key, documents] of entries) {
        result[key] = documents;
      }
      return result;
    },

    /**
     * List one page of the documents of a collection attached to this chat.
     *
     * @param {number} collectionId - Collection ID (from `pt.listCollections()`)
     * @param {object} [options]
     * @param {number} [options.limit] - Page size, 1-1000 (default 100)
     * @param {number} [options.offset] - Documents to skip (default 0); use `pagination.next_offset`
     * @param {string} [options.nameContains] - Case-insensitive substring of the document name
     * @param {string} [options.sort] - 'name' (default) or 'created_at' (when added to the collection)
     * @param {string} [options.order] - 'asc' (default) or 'desc'
     * @returns {Promise<object>} `{ collection_id, documents, count,
     *   pagination: { limit, offset, has_more, next_offset, total } }`
     *
     * @example
     * // Page through every document
     * let offset = 0, all = [];
     * while (offset !== null) {
     *   const page = await pt.listCollectionDocuments(10, { offset, limit: 500 });
     *   all.push(...page.documents);
     *   offset = page.pagination.next_offset;
     * }
     *
     * @example
     * // Search box: newest matching documents first
     * const page = await pt.listCollectionDocuments(10, {
     *   nameContains: 'invoice', sort: 'created_at', order: 'desc', limit: 20
     * });
     */
    listCollectionDocuments: async function(collectionId, options = {}) {
      options = options || {};
      if (collectionId === undefined || collectionId === null) {
        throw new Error('collectionId is required');
      }
      const params = { collection_id: collectionId };
      if (options.limit != null) params.limit = options.limit;
      if (options.offset != null) params.offset = options.offset;
      if (options.nameContains != null) params.name_contains = options.nameContains;
      if (options.sort != null) params.sort = options.sort;
      if (options.order != null) params.order = options.order;
      const response = await this.action('list_collection_documents', params);
      return response.result;
    },

    /**
     * Search for images within a collection using either an image file or a text query.
     *
     * @param {object} options - Search options
     * @param {number} options.collectionId - Collection ID to search in (required)
     * @param {string} options.query - Text query for text-based search (provide either query or imageFile, not both)
     * @param {File} options.imageFile - Image file for image-based search (provide either query or imageFile, not both)
     * @param {string} options.searchType - Search type: "mmr", "similarity", or "similarity_score_threshold" (default: "mmr")
     * @param {number} options.topK - Number of results to return, 1-100 (default: server default)
     * @param {number} options.scoreThreshold - Minimum similarity score 0-1 (default: server default)
     * @returns {Promise<Array>} Array of search result objects with text and metadata
     *
     * @example
     * // Text-based image search
     * const results = await pt.searchImagesInCollection({
     *   collectionId: 10,
     *   query: 'sunset over ocean',
     *   topK: 5
     * });
     * results.forEach(r => console.log(r.metadata));
     *
     * @example
     * // Image-based search (find similar images)
     * const fileInput = document.getElementById('imageInput');
     * const results = await pt.searchImagesInCollection({
     *   collectionId: 10,
     *   imageFile: fileInput.files[0],
     *   topK: 10,
     *   scoreThreshold: 0.7
     * });
     *
     * @example
     * // Display image search results
     * const results = await pt.searchImagesInCollection({
     *   collectionId: 10,
     *   query: 'product photos',
     *   searchType: 'similarity'
     * });
     * results.forEach(r => {
     *   const img = document.createElement('img');
     *   img.src = r.metadata.source_url || r.metadata.download_url;
     *   document.getElementById('gallery').appendChild(img);
     * });
     */
    searchImagesInCollection: async function(options = {}) {
      if (!this.chatId || !this.csrfToken || !this.scopedToken) {
        throw new Error('PrimeThink library not initialized. Call pt.init() first.');
      }

      const { collectionId, query, imageFile, searchType, topK, scoreThreshold } = options;

      if (!collectionId) {
        throw new Error('collectionId is required');
      }
      if (!query && !imageFile) {
        throw new Error('Either query or imageFile is required');
      }
      if (query && imageFile) {
        throw new Error('Provide either query or imageFile, not both');
      }

      const params = {
        collection_id: collectionId
      };
      if (query) params.query = query;
      if (searchType) params.search_type = searchType;
      if (topK !== undefined) params.top_k = topK;
      if (scoreThreshold !== undefined) params.score_threshold = scoreThreshold;

      if (imageFile) {
        // Use FormData for file upload
        const formData = new FormData();
        formData.append('files', imageFile);
        formData.append('action_data', JSON.stringify({
          action: 'search_images_in_collection',
          params: params
        }));

        try {
          const response = await this._liveFetch(this._getUrl(`/api/v1/live/${this.chatId}/action`), {
            method: 'POST',
            body: formData
          });

          const result = await response.json();

          if (!response.ok) {
            const errorMsg = result.error || result.detail || 'Image search failed';
            throw new Error(errorMsg);
          }

          if (!result.success) {
            throw new Error(result.error || 'Image search failed');
          }

          return result.result;
        } catch (error) {
          console.error('pt.searchImagesInCollection error:', error);
          throw error;
        }
      } else {
        // Text-based search, use standard action
        const response = await this.action('search_images_in_collection', params);
        return response.result;
      }
    },

    /**
     * Get detailed information about a document by its path
     * Returns DocumentInChat object with the full Document object nested inside.
     * This provides complete metadata about both the document-in-chat relationship and the underlying document.
     *
     * @param {string} documentPath - Path to the document (supports @public, @liveapp prefixes, or chat-relative paths)
     * @returns {Promise<object>} DocumentInChat object with nested document
     *
     * Response structure:
     * - id: DocumentInChat ID
     * - chat_id: Associated chat ID
     * - name: Display name in chat
     * - custom_name: Custom display name (if set)
     * - path: ltree path in chat's document hierarchy
     * - document: Full Document object with:
     *   - id: Document ID
     *   - name: Original filename
     *   - size: File size in bytes
     *   - mimetype: MIME type
     *   - status: Processing status ('Added', 'Loaded', 'Processed', 'Ready', 'Error')
     *   - extracted_text: Extracted text content (if available)
     *   - created_at: Creation timestamp
     *   - updated_at: Last update timestamp
     *   - And other document metadata...
     *
     * Path resolution:
     * - "@public/file.pdf" → Public files (no chat membership required)
     * - "@liveapp/data.json" → Live app files (group membership required)
     * - "folder/file.txt" → Chat-specific path (chat membership required)
     * - "file.txt" → Searches in order: @public → @liveapp → chat root
     *
     * @example
     * // Get info about a live app file
     * const docInfo = await pt.getDocumentInfo('@liveapp/config.json');
     * console.log('Document ID:', docInfo.document.id);
     * console.log('File size:', docInfo.document.size);
     * console.log('Status:', docInfo.document.status);
     *
     * @example
     * // Check if document is ready for processing
     * const docInfo = await pt.getDocumentInfo('reports/annual.pdf');
     * if (docInfo.document.status === 'Ready') {
     *   const text = await pt.getDocumentText(docInfo.document.id);
     *   console.log('Document text:', text);
     * }
     *
     * @example
     * // Get document metadata for display
     * const docInfo = await pt.getDocumentInfo('@public/demo.pdf');
     * document.getElementById('fileName').textContent = docInfo.name;
     * document.getElementById('fileSize').textContent = formatBytes(docInfo.document.size);
     * document.getElementById('fileType').textContent = docInfo.document.mimetype;
     */
    getDocumentInfo: async function(documentPath) {
      if (!documentPath || typeof documentPath !== 'string') {
        throw new Error('documentPath must be a non-empty string');
      }

      const response = await this.action('get_document_info', {
        document_path: documentPath
      });
      return response.result;
    },

    /**
     * Get detailed information about a document by its ID.
     * Returns a DocumentInChat object with the full Document object nested inside,
     * providing complete metadata about both the document-in-chat relationship and
     * the underlying document.
     *
     * @param {number} documentId - The document ID
     * @returns {Promise<object>} DocumentInChat object with nested document metadata
     *
     * @example
     * // Get document info by ID
     * const docInfo = await pt.getDocumentInfoById(42);
     * console.log('Name:', docInfo.name);
     * console.log('MIME type:', docInfo.document.mimetype);
     * console.log('Status:', docInfo.document.status);
     *
     * @example
     * // Use with documents from a collection
     * const docs = await pt.getDocumentsInCollections([10]);
     * const firstDoc = docs['10'][0];
     * const fullInfo = await pt.getDocumentInfoById(firstDoc.id);
     * console.log('UUID:', fullInfo.document.uuid);
     *
     * @example
     * // Check if document is ready for processing
     * const docInfo = await pt.getDocumentInfoById(documentId);
     * if (docInfo.document.status === 'Ready') {
     *   const text = await pt.getDocumentText(docInfo.document.id);
     *   console.log('Document text:', text);
     * }
     */
    getDocumentInfoById: async function(documentId) {
      if (!documentId || (typeof documentId !== 'number' && typeof documentId !== 'string')) {
        throw new Error('documentId must be a valid number or numeric string');
      }

      const response = await this.action('get_document_info_by_id', {
        document_id: documentId
      });
      return response.result;
    },

    /**
     * Get information about the current chat
     * Returns basic metadata including chat ID, name, and creation timestamp.
     *
     * @returns {Promise<object>} Chat information object
     *
     * Response structure:
     * - chat_id: The chat ID (integer)
     * - name: Chat name/title
     * - created_at: ISO timestamp of when the chat was created
     *
     * @example
     * // Get current chat details
     * const chatInfo = await pt.getChatInfo();
     * console.log(`Chat: ${chatInfo.name}`);
     * console.log(`Created: ${chatInfo.created_at}`);
     *
     * @example
     * // Display chat header
     * const info = await pt.getChatInfo();
     * document.getElementById('chatName').textContent = info.name;
     * document.getElementById('chatId').textContent = `ID: ${info.chat_id}`;
     *
     * @example
     * // Show chat age
     * const info = await pt.getChatInfo();
     * const created = new Date(info.created_at);
     * const age = Math.floor((Date.now() - created) / (1000 * 60 * 60 * 24));
     * console.log(`Chat is ${age} days old`);
     */
    getChatInfo: async function() {
      const response = await this.action('get_chat_info', {});
      return response.result;
    },

    /**
     * Rename the current chat
     * Updates the chat's display name/title.
     *
     * @param {string} name - The new name for the chat
     * @returns {Promise<object>} Result with success status and updated chat info
     *
     * Response structure:
     * - success: boolean indicating if the operation was successful
     * - chat_id: The chat ID (integer)
     * - name: The new chat name
     *
     * @example
     * // Rename the chat
     * const result = await pt.renameChat('Project Alpha Discussion');
     * console.log(`Chat renamed to: ${result.name}`);
     *
     * @example
     * // Rename with user input
     * const newName = prompt('Enter new chat name:');
     * if (newName) {
     *   await pt.renameChat(newName);
     *   document.getElementById('chatTitle').textContent = newName;
     * }
     *
     * @example
     * // Rename based on content
     * const info = await pt.getChatInfo();
     * const timestamp = new Date().toLocaleDateString();
     * await pt.renameChat(`${info.name} - ${timestamp}`);
     */
    renameChat: async function(name) {
      if (!name || typeof name !== 'string') {
        throw new Error('name must be a non-empty string');
      }

      const response = await this.action('rename_chat', { name: name });
      return response.result;
    },

    /**
     * Get paginated message history from the current chat
     * Returns messages in reverse chronological order with full details including
     * sender info, attachments, reactions, and reply references.
     *
     * @param {object} [options={}] - Pagination options
     * @param {number} [options.size=25] - Number of messages per page
     * @param {number} [options.beforeMessageId] - Load messages older than this ID (backward pagination)
     * @param {number} [options.afterMessageId] - Load messages newer than this ID (forward pagination)
     * @param {number} [options.anchorMessageId] - Jump to a specific message, returning ~25 older and ~25 newer messages around it
     * @returns {Promise<Array>} Array of message objects
     *
     * Message object structure:
     * - id: Message ID (number)
     * - message: Message text content (string)
     * - created_at: ISO timestamp of when the message was sent
     * - user_type: 'user' or 'virtual_assistant'
     * - type: Message type (e.g. 'text', 'system')
     * - from_user: Sender user details (object, if sent by a user)
     * - from_virtual_assistant: VA details (object, if sent by a VA)
     * - message_attachments: Array of attached documents
     * - aggregated_reactions: Reaction counts and details
     * - replying_to_message: The parent message if this is a reply
     *
     * @example
     * // Load the latest messages
     * const messages = await pt.getChatMessages();
     * messages.forEach(msg => console.log(msg.from_user?.name, msg.message));
     *
     * @example
     * // Load older messages for infinite scroll
     * const firstBatch = await pt.getChatMessages();
     * const oldestId = firstBatch[firstBatch.length - 1].id;
     * const olderMessages = await pt.getChatMessages({ beforeMessageId: oldestId });
     *
     * @example
     * // Jump to a specific message
     * const around = await pt.getChatMessages({ anchorMessageId: 5678 });
     */
    getChatMessages: async function(options = {}) {
      const params = {};
      if (options.size != null) params.size = options.size;
      if (options.beforeMessageId != null) params.before_message_id = options.beforeMessageId;
      if (options.afterMessageId != null) params.after_message_id = options.afterMessageId;
      if (options.anchorMessageId != null) params.anchor_message_id = options.anchorMessageId;

      const response = await this.action('get_chat_messages', params);
      return response.result;
    },

    // ============================================================================
    // MEDIA GENERATION METHODS
    // ============================================================================

    /**
     * Generate AI-powered images from text descriptions
     *
     * @param {object} options - Image generation options
     * @param {string} options.prompt - Text description of the image to generate (required)
     * @param {string} options.provider - Provider: 'auto', 'openai', or 'google' (default: user setting or 'auto')
     * @param {string} options.style - Image style (default: 'realistic')
     * @param {string} options.size - Image dimensions (default: '1024x1024')
     * @param {Array<string|File|Blob>|FileList} options.reference_images - Reference files: File/Blob objects
     *   (uploaded), or strings - a public http(s) URL, a data URL (data:image/png;base64,...) or plain base64.
     *   OpenAI accepts PNG, JPEG and WEBP images; Google also accepts PDF, plain text, Markdown and CSV files.
     * @param {string[]} options.reference_document_ids - UUIDs of existing documents to use as references
     * @param {number} options.reference_weight - Influence of reference images 0.0-1.0 (default: 0.5)
     * @param {string} options.folder - Destination folder for saving (default: 'images')
     * @param {number} options.count - Number of images to generate 1-4 (default: 1)
     * @param {string} options.negative_prompt - What to avoid in the image
     * @param {string} options.name - Custom filename for the generated image (without extension)
     * @returns {Promise<object>} Result with success, message, and images array containing {id, uuid, name, path} for each generated image
     *
     * Supported sizes:
     * - 'auto' - Automatically determine optimal size
     * - '1024x1024' - Square format
     * - '1536x1024' - Landscape format
     * - '1024x1536' - Portrait format
     * - '256x256' - Small square
     * - '512x512' - Medium square
     * - '1792x1024' - Wide landscape
     * - '1024x1792' - Tall portrait
     *
     * @example
     * // Basic image generation
     * await pt.generateImage({
     *   prompt: "A serene mountain landscape at sunset",
     *   size: "1536x1024"
     * });
     *
     * @example
     * // With style and negative prompt
     * await pt.generateImage({
     *   prompt: "A modern minimalist office interior",
     *   style: "realistic",
     *   size: "1024x1024",
     *   negative_prompt: "people, clutter, dark"
     * });
     *
     * @example
     * // Generate multiple variations
     * await pt.generateImage({
     *   prompt: "Abstract geometric patterns",
     *   size: "1024x1024",
     *   count: 4
     * });
     *
     * @example
     * // Using reference images
     * await pt.generateImage({
     *   prompt: "Product photo of a coffee mug",
     *   reference_images: ["https://example.com/style.jpg"],
     *   reference_weight: 0.7
     * });
     *
     * @example
     * // Uploading a file picked by the user, or reusing a document already in the chat
     * await pt.generateImage({
     *   prompt: "An infographic summarising this report",
     *   provider: "google",
     *   reference_images: document.querySelector('input[type=file]').files,
     *   reference_document_ids: ["8f6c2a1e-..."]
     * });
     *
     * @example
     * // Organize in folders
     * await pt.generateImage({
     *   prompt: "Company logo design",
     *   folder: "logos/concepts"
     * });
     *
     * @example
     * // With custom filename
     * const result = await pt.generateImage({
     *   prompt: "Product hero image",
     *   name: "hero-banner",
     *   folder: "marketing"
     * });
     * // result.images = [{ id: 123, uuid: "...", name: "hero-banner.png", path: "/marketing" }]
     */
    generateImage: async function(options) {
      if (!options || !options.prompt || typeof options.prompt !== 'string') {
        throw new Error('options.prompt must be a non-empty string');
      }

      const params = {
        prompt: options.prompt
      };

      // Optional parameters
      if (options.provider) {
        params.provider = options.provider;
      }
      if (options.style) {
        params.style = options.style;
      }
      if (options.size) {
        params.size = options.size;
      }
      // Strings travel in the JSON params; File/Blob objects are uploaded as files.
      const referenceFiles = [];
      if (options.reference_images) {
        const referenceStrings = [];
        for (const ref of Array.from(options.reference_images)) {
          if (typeof ref === 'string') {
            referenceStrings.push(ref);
          } else if (ref && typeof ref === 'object' && typeof ref.arrayBuffer === 'function') {
            referenceFiles.push(ref);
          } else {
            throw new Error('options.reference_images entries must be strings or File/Blob objects');
          }
        }
        if (referenceStrings.length) {
          params.reference_images = referenceStrings;
        }
      }
      if (options.reference_document_ids && Array.isArray(options.reference_document_ids)) {
        params.reference_document_ids = options.reference_document_ids;
      }
      if (options.reference_weight !== undefined) {
        params.reference_weight = options.reference_weight;
      }
      if (options.folder) {
        params.folder = options.folder;
      }
      if (options.count) {
        params.count = options.count;
      }
      if (options.negative_prompt) {
        params.negative_prompt = options.negative_prompt;
      }
      if (options.name) {
        params.name = options.name;
      }

      const response = await this.action('generate_image', params, referenceFiles);
      return response;
    },

    /**
     * Generate natural-sounding speech from text or dialogue scripts
     *
     * @param {object} options - Voice generation options
     * @param {string} options.text - Text to convert to speech (for single-voice content)
     * @param {object[]} options.dialogue - Array of speaker objects (for multi-voice content)
     * @param {string} options.voice - Voice ID or name
     * @param {string} options.instructions - Voice style and delivery instructions
     * @param {string} options.model - TTS model to use
     * @param {string} options.provider - Provider: 'openai', 'google', or 'elevenlabs'
     * @param {string} options.folder - Destination folder for saving (default: 'audio')
     * @param {boolean} options.streaming - Enable streaming response (default: false)
     * @param {string} options.name - Custom filename for the generated audio (without extension)
     * @returns {Promise<object>} Result with success, message, and voice array containing {id, uuid, name, path} for each generated audio file
     *
     * Either text or dialogue must be provided.
     *
     * Dialogue item structure:
     * - speaker: Speaker name
     * - text: What the speaker says
     * - voice_id: Voice ID for this speaker
     * - description: Optional tone/emotion description
     *
     * OpenAI voices:
     * - 'alloy' - Neutral and balanced
     * - 'echo' - Male, clear and articulate
     * - 'fable' - Warm and expressive
     * - 'onyx' - Deep and authoritative
     * - 'nova' - Energetic and bright
     * - 'shimmer' - Soft and gentle
     *
     * @example
     * // Basic text-to-speech
     * await pt.generateVoice({
     *   text: "Welcome to PrimeThink.",
     *   voice: "alloy",
     *   provider: "openai"
     * });
     *
     * @example
     * // With voice instructions
     * await pt.generateVoice({
     *   text: "This is an important announcement.",
     *   voice: "onyx",
     *   instructions: "Speak with authority and urgency",
     *   provider: "openai"
     * });
     *
     * @example
     * // Multi-speaker dialogue
     * await pt.generateVoice({
     *   provider: "openai",
     *   dialogue: [
     *     {
     *       speaker: "Host",
     *       text: "Welcome to the podcast!",
     *       voice_id: "fable",
     *       description: "enthusiastic"
     *     },
     *     {
     *       speaker: "Guest",
     *       text: "Thanks for having me.",
     *       voice_id: "echo",
     *       description: "professional"
     *     }
     *   ]
     * });
     *
     * @example
     * // Save to specific folder
     * await pt.generateVoice({
     *   text: "Chapter 1: The Beginning...",
     *   voice: "onyx",
     *   instructions: "Storytelling voice with dramatic pauses",
     *   folder: "audiobooks/chapter1"
     * });
     *
     * @example
     * // With custom filename
     * const result = await pt.generateVoice({
     *   text: "Welcome message",
     *   voice: "alloy",
     *   name: "welcome-audio"
     * });
     * // result.voice = [{ id: 123, uuid: "...", name: "welcome-audio.mp3", path: "/audio" }]
     */
    generateVoice: async function(options) {
      if (!options) {
        throw new Error('options object is required');
      }
      if (!options.text && !options.dialogue) {
        throw new Error('Either options.text or options.dialogue must be provided');
      }
      if (options.text && options.dialogue) {
        throw new Error('Provide either options.text or options.dialogue, not both');
      }

      const params = {};

      // Text or dialogue
      if (options.text) {
        if (typeof options.text !== 'string') {
          throw new Error('options.text must be a string');
        }
        params.text = options.text;
      }
      if (options.dialogue) {
        if (!Array.isArray(options.dialogue)) {
          throw new Error('options.dialogue must be an array');
        }
        params.dialogue = options.dialogue;
      }

      // Optional parameters
      if (options.voice) {
        params.voice = options.voice;
      }
      if (options.instructions) {
        params.instructions = options.instructions;
      }
      if (options.model) {
        params.model = options.model;
      }
      if (options.provider) {
        params.provider = options.provider;
      }
      if (options.folder) {
        params.folder = options.folder;
      }
      if (options.streaming !== undefined) {
        params.streaming = options.streaming;
      }
      if (options.name) {
        params.name = options.name;
      }

      const response = await this.action('generate_voice', params);
      return response;
    },

    // ============================================================================
    // AUDIO DIARIZATION METHODS
    // ============================================================================

    /**
     * Transcribe an audio document with speaker diarization
     *
     * Takes an audio document saved in the chat and produces a verbatim transcript
     * with [MM:SS] timestamps and Speaker labels for each turn. The transcript is
     * saved as a markdown document inside the chat.
     *
     * @param {object} options - Diarization options
     * @param {number} options.document_id - The ID of the audio document in the chat to transcribe
     * @param {number} [options.speaker_count] - Number of distinct speakers (1-20). Leave empty to auto-detect.
     * @param {string} [options.extra_instructions] - Extra instructions for the diarization model (language hints, speaker names, etc.)
     * @param {string} [options.folder="transcripts"] - Destination folder for the transcript document
     * @param {string} [options.filename] - Custom filename for the transcript. Defaults to '<audio_name>_transcript.md'.
     * @returns {Promise<object>} Result with success, message, transcript text, and documents array
     *
     * Response structure:
     * - success: boolean
     * - message: Confirmation message (e.g., "Diarized transcript saved to the 'transcripts' folder")
     * - transcript: The full transcript text with timestamps and speaker labels
     * - documents: Array of saved document objects with {id, uuid, name, path}
     *
     * Transcript format:
     * [MM:SS] Speaker 1: <text>
     * [MM:SS] Speaker 2: <text>
     *
     * Supported audio formats: MP3, WAV, M4A, OGG, FLAC, AAC, WEBM, OPUS
     *
     * @example
     * // Basic diarization with auto-detected speakers
     * const result = await pt.diarizeAudio({
     *   document_id: 456
     * });
     * console.log(result.transcript);
     *
     * @example
     * // Specify speaker count
     * await pt.diarizeAudio({
     *   document_id: 456,
     *   speaker_count: 3
     * });
     *
     * @example
     * // With extra instructions for language and speaker names
     * await pt.diarizeAudio({
     *   document_id: 456,
     *   speaker_count: 2,
     *   extra_instructions: "The audio is in Italian. Speakers are Marco and Giulia."
     * });
     *
     * @example
     * // Save to custom folder with custom filename
     * await pt.diarizeAudio({
     *   document_id: 456,
     *   folder: "meetings/2024-03",
     *   filename: "team-standup-march-15"
     * });
     *
     * @example
     * // Full workflow: list documents, find audio, diarize
     * const docs = await pt.list('documents');
     * const audioDoc = docs.find(d => d.name.endsWith('.m4a'));
     * if (audioDoc) {
     *   const result = await pt.diarizeAudio({
     *     document_id: audioDoc.id,
     *     speaker_count: 2,
     *     folder: "transcripts/meetings"
     *   });
     *   console.log('Transcript saved:', result.documents[0].name);
     * }
     */
    diarizeAudio: async function(options) {
      if (!options || !options.document_id) {
        throw new Error('options.document_id is required');
      }
      if (typeof options.document_id !== 'number' || options.document_id <= 0) {
        throw new Error('options.document_id must be a positive integer');
      }
      if (options.speaker_count !== undefined && options.speaker_count !== null) {
        if (typeof options.speaker_count !== 'number' || options.speaker_count < 1 || options.speaker_count > 20) {
          throw new Error('options.speaker_count must be an integer between 1 and 20');
        }
      }

      const params = {
        document_id: options.document_id
      };

      if (options.speaker_count) {
        params.speaker_count = options.speaker_count;
      }
      if (options.extra_instructions) {
        params.extra_instructions = options.extra_instructions;
      }
      if (options.folder) {
        params.folder = options.folder;
      }
      if (options.filename) {
        params.filename = options.filename;
      }

      const response = await this.action('diarize_audio', params);
      return response;
    },

    // ============================================================================
    // SPEECH-TO-TEXT METHODS
    // ============================================================================

    /**
     * Generate a short-lived token for realtime speech-to-text
     *
     * Returns a token and WebSocket URL that the client uses to stream microphone
     * audio directly to the provider. The provider's API key (ELEVENLABS_API_KEY or
     * OPENAI_API_KEY) must be set as a variable for the user or group.
     *
     * - `elevenlabs` (default): single-use ElevenLabs Scribe v2 token, valid for
     *   15 minutes. Pass it as the `token` query parameter. The server detects
     *   speech turns itself.
     * - `openai`: OpenAI Realtime client secret bound to a `gpt-live-transcribe`
     *   transcription session (24 kHz mono PCM16, no server-side turn detection).
     *   It can open sessions for 10 minutes; an open session keeps running. Pass
     *   it as a WebSocket subprotocol, stream base64 PCM16 with
     *   `input_audio_buffer.append`, and send `input_audio_buffer.commit` when the
     *   speaker pauses to get that turn's final transcript.
     *
     * @param {object} [options]
     * @param {'elevenlabs'|'openai'} [options.provider='elevenlabs'] - Transcription provider
     * @returns {Promise<object>} Result with token and websocket_url
     *
     * Response structure:
     * - token: Short-lived authentication token for the WebSocket connection
     * - websocket_url: The provider's realtime WebSocket URL to connect to
     * - expires_in_seconds: Seconds left to open a session (openai only)
     *
     * @example
     * // ElevenLabs Scribe v2
     * const { token, websocket_url } = await pt.sttStreamToken();
     * const ws = new WebSocket(`${websocket_url}?token=${token}&model_id=scribe_v2_realtime`
     *   + '&audio_format=pcm_16000&commit_strategy=vad');
     *
     * @example
     * // OpenAI gpt-live-transcribe
     * const { token, websocket_url } = await pt.sttStreamToken({ provider: 'openai' });
     * const ws = new WebSocket(websocket_url, ['realtime', `openai-insecure-api-key.${token}`]);
     * ws.onmessage = (e) => {
     *   const event = JSON.parse(e.data);
     *   if (event.type === 'conversation.item.input_audio_transcription.delta') showPartial(event.delta);
     *   if (event.type === 'conversation.item.input_audio_transcription.completed') addFinal(event.transcript);
     * };
     * // For each 24 kHz PCM16 chunk:
     * ws.send(JSON.stringify({ type: 'input_audio_buffer.append', audio: base64Pcm16 }));
     * // When the speaker pauses:
     * ws.send(JSON.stringify({ type: 'input_audio_buffer.commit' }));
     */
    sttStreamToken: async function(options = {}) {
      const params = {};
      if (options && options.provider) params.provider = options.provider;
      const response = await this.action('stt_stream_token', params);
      return response;
    },

    // ============================================================================
    // STREAMING MESSAGE METHODS
    // ============================================================================

    /**
     * Stop a streaming message that is currently in progress
     *
     * Halts a streaming AI response that is being generated. Use this when the user
     * wants to stop a long-running generation or no longer needs the response.
     *
     * @param {string} streamingTaskId - The unique identifier of the streaming task to stop
     * @returns {Promise<object>} Result with success status and message
     *
     * Response structure:
     * - success: boolean indicating if the operation was successful
     * - message: Confirmation message (e.g., "Streaming task has been stopped.")
     *
     * @example
     * // Stop a streaming message
     * const taskId = 'abc123-task-id';
     * const result = await pt.stopStreamingMessage(taskId);
     * console.log(result.message); // "Streaming task has been stopped."
     *
     * @example
     * // Stop with error handling
     * try {
     *   await pt.stopStreamingMessage(currentTaskId);
     *   console.log('Message generation stopped');
     * } catch (error) {
     *   console.error('Failed to stop:', error.message);
     * }
     *
     * @example
     * // Stop button implementation
     * document.getElementById('stopBtn').addEventListener('click', async () => {
     *   if (activeStreamingTaskId) {
     *     await pt.stopStreamingMessage(activeStreamingTaskId);
     *     activeStreamingTaskId = null;
     *     updateUI('stopped');
     *   }
     * });
     */
    stopStreamingMessage: async function(streamingTaskId) {
      if (!streamingTaskId || typeof streamingTaskId !== 'string') {
        throw new Error('streamingTaskId must be a non-empty string');
      }

      const response = await this.action('delete_streaming_task', {
        streaming_task_id: streamingTaskId
      });

      return response;
    },

    // ============================================================================
    // DB COLLECTIONS
    // ============================================================================

    /**
     * Version identifier for feature detection
     */
    version: '2.0.0',

    /**
     * Cache for attached DB collections list
     * @private
     */
    _dbCollectionsCache: null,

    /**
     * Fetch and cache the list of DB collections attached to this chat.
     * @private
     * @returns {Promise<Array>} Array of {collection_id, name, access_mode, attached_at}
     */
    _fetchDbCollections: async function() {
      if (this._dbCollectionsCache) {
        return this._dbCollectionsCache;
      }
      const response = await this.action('db_list_collections', {});
      this._dbCollectionsCache = response.result;
      return this._dbCollectionsCache;
    },

    /**
     * Invalidate the DB collections cache (e.g., when a collection is attached/detached).
     * @private
     */
    _invalidateDbCollectionsCache: function() {
      this._dbCollectionsCache = null;
    },

    /**
     * Get a scoped DB client for a DB Collection, referenced by name or by id.
     *
     * Returns synchronously — the collection is resolved lazily on the first
     * CRUD call. This allows `const db = pt.db('project-db')` at module scope.
     *
     * Pass the numeric collection id (from `db_list_collections`) to target a
     * collection unambiguously, e.g. when two attached collections share a name.
     *
     * The returned client exposes the same CRUD methods as `pt` itself:
     * - list(options), get(entityId), add(entityName, data), edit(entityId, data, merge, ifUnchangedSince)
     * - batchAdd(entityName, dataArray), batchEdit(items), delete(entityId), batchDelete(ids)
     *
     * @param {string|number} collection - The DB Collection name, or its numeric id
     * @returns {DbCollectionClient} A scoped client for the collection
     *
     * @example
     * const db = pt.db('project-db');
     * const issues = await db.list({ entityNames: ['issue'] });
     * await db.add('issue', { title: 'Bug report', status: 'open' });
     *
     * // By id
     * const byId = pt.db(42);
     */
    db: function(collection) {
      var isId = typeof collection === 'number' && Number.isInteger(collection) && collection > 0;
      var isName = typeof collection === 'string' && collection.length > 0;
      if (!isId && !isName) {
        throw new Error('collection must be a non-empty string name or a positive integer id');
      }
      return new DbCollectionClient(collection, this);
    }
  };

  function _isPlainObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
  }

  /**
   * Client for performing CRUD operations on a specific DB Collection.
   * Created via pt.db('collection-name') or pt.db(collectionId). All methods mirror
   * the pt.* CRUD API but target the collection's entity store.
   *
   * @class
   * @param {string|number} collection - The DB Collection name, or its numeric id
   * @param {object} pt - Reference to the pt library instance
   */
  function DbCollectionClient(collection, pt) {
    if (typeof collection === 'number') {
      this.collectionId = collection;
      this.collectionName = null;
    } else {
      this.collectionId = null;
      this.collectionName = collection;
    }
    this._pt = pt;
  }

  /**
   * Merge the collection reference (collection_id or collection_name) into action params.
   * @private
   */
  DbCollectionClient.prototype._params = function(params) {
    var ref = this.collectionId !== null
      ? { collection_id: this.collectionId }
      : { collection_name: this.collectionName };
    return Object.assign(ref, params);
  };

  /**
   * List entities in this DB Collection with optional filtering, search,
   * sorting and pagination. Takes pt.list()'s options and row limits (at most
   * 1000 rows per call, 100 by default) plus search, orderBy, orderDir,
   * orderType, after and includeTotal (DB Collections only).
   *
   * For large collections, page with a cursor: pass `limit` and, for each
   * next page, `after: meta.pagination.next_cursor` (null on the last page).
   * Deep cursor pages cost the same as the first; deep `offset` pages do not.
   *
   * @param {object} options - Query options
   * @param {string[]} [options.entityNames] - Entity types to filter
   * @param {object} [options.filters] - JSON field filters with operator support
   * @param {string} [options.search] - Full-text search over every text and number value;
   *   every word must match, as a prefix ("scriv" finds "Scrivania"). Default order: relevance
   * @param {string} [options.orderBy] - 'created_at', 'updated_at', 'id', '_relevance' or a data field
   *   ('data.<field>' for a field named like a column)
   * @param {string} [options.orderDir] - 'asc' or 'desc' (default 'desc' for columns and relevance,
   *   'asc' for data fields)
   * @param {string} [options.orderType] - Data fields only: 'text' (default) or 'number'
   * @param {string} [options.after] - The previous page's pagination.next_cursor
   * @param {boolean} [options.includeTotal] - Also return total (counted up to 10,000) and total_capped
   * @param {number} [options.limit] - Max results (default 100, max 1000)
   * @param {number} [options.offset] - Skip count
   * @param {number} [options.page] - Page number (1-indexed)
   * @param {number} [options.pageSize] - Items per page
   * @param {boolean} [options.returnMetadata] - If true, return {entities, count, pagination}, plus
   *   total and total_capped when includeTotal is set
   * @returns {Promise<Array|object>} Entities array or metadata object
   */
  DbCollectionClient.prototype.list = async function(options) {
    options = options || {};
    var response = await this._pt.action('db_list', this._params({
      entity_names: options.entityNames,
      filters: options.filters,
      search: options.search,
      order_by: options.orderBy,
      order_dir: options.orderDir,
      order_type: options.orderType,
      after: options.after,
      include_total: options.includeTotal,
      limit: options.limit,
      offset: options.offset,
      page: options.page,
      page_size: options.pageSize
    }));

    var result = response.result;
    if (options.returnMetadata === true) {
      var meta = {
        entities: result.entities,
        count: result.count,
        pagination: result.pagination
      };
      // Only with includeTotal: the server sends total and total_capped then.
      if (result.total !== undefined) {
        meta.total = result.total;
        meta.total_capped = result.total_capped;
      }
      return meta;
    }
    return result.entities;
  };

  /**
   * Get a single entity by ID from this DB Collection.
   * @param {number} entityId - The entity ID
   * @returns {Promise<object>} The entity object
   */
  DbCollectionClient.prototype.get = async function(entityId) {
    if (!entityId) {
      throw new Error('entityId is required');
    }
    var response = await this._pt.action('db_get', this._params({
      entity_id: entityId
    }));
    return response.result;
  };

  /**
   * Create a new entity in this DB Collection.
   * @param {string} entityName - The entity type name
   * @param {object} data - The entity data
   * @returns {Promise<object>} The created entity
   */
  DbCollectionClient.prototype.add = async function(entityName, data) {
    if (!entityName || typeof entityName !== 'string') {
      throw new Error('entityName must be a non-empty string');
    }
    if (!_isPlainObject(data)) {
      throw new Error('data must be a plain object');
    }
    var response = await this._pt.action('db_add', this._params({
      entity_name: entityName,
      data: data
    }));
    return response.result;
  };

  /**
   * Batch create entities in this DB Collection.
   * @param {string} entityName - The entity type name
   * @param {Array<object>} dataArray - Array of entity data objects
   * @returns {Promise<Array>} Array of results with success/error per item
   */
  DbCollectionClient.prototype.batchAdd = async function(entityName, dataArray) {
    if (!entityName || typeof entityName !== 'string') {
      throw new Error('entityName must be a non-empty string');
    }
    if (!Array.isArray(dataArray) || dataArray.length === 0) {
      throw new Error('dataArray must be a non-empty array');
    }
    for (var i = 0; i < dataArray.length; i++) {
      if (!_isPlainObject(dataArray[i])) {
        throw new Error('each item in dataArray must be a plain object');
      }
    }
    var response = await this._pt.action('db_batch_add', this._params({
      entity_name: entityName,
      items: dataArray
    }));
    return response.result;
  };

  /**
   * Update an entity in this DB Collection.
   * @param {number} entityId - The entity ID
   * @param {object} data - The updated data
   * @param {boolean} [merge=false] - If true, merge with existing data
   * @param {string} [ifUnchangedSince] - ISO timestamp for optimistic locking
   * @returns {Promise<object>} The updated entity or conflict info
   */
  DbCollectionClient.prototype.edit = async function(entityId, data, merge, ifUnchangedSince) {
    if (!entityId) {
      throw new Error('entityId is required');
    }
    if (!_isPlainObject(data)) {
      throw new Error('data must be a plain object');
    }
    var params = this._params({
      entity_id: entityId,
      data: data,
      merge: merge || false
    });
    if (ifUnchangedSince) {
      params.if_unchanged_since = ifUnchangedSince;
    }
    var response = await this._pt.action('db_edit', params);
    return response.result;
  };

  /**
   * Batch update entities in this DB Collection.
   * @param {Array<object>} items - Array of {id, data, merge?, if_unchanged_since?}
   * @returns {Promise<Array>} Array of results with success/conflict per item
   */
  DbCollectionClient.prototype.batchEdit = async function(items) {
    if (!Array.isArray(items) || items.length === 0) {
      throw new Error('items must be a non-empty array');
    }
    for (var i = 0; i < items.length; i++) {
      if (!_isPlainObject(items[i])) {
        throw new Error('each item must be a plain object');
      }
      if (!items[i].id) {
        throw new Error('each item must have an id property');
      }
      if (!_isPlainObject(items[i].data)) {
        throw new Error('each item must have a data property that is a plain object');
      }
    }
    var response = await this._pt.action('db_batch_edit', this._params({
      items: items
    }));
    return response.result;
  };

  /**
   * Delete an entity from this DB Collection.
   * @param {number} entityId - The entity ID
   * @returns {Promise<object>} Deletion confirmation
   */
  DbCollectionClient.prototype.delete = async function(entityId) {
    if (!entityId) {
      throw new Error('entityId is required');
    }
    var response = await this._pt.action('db_delete', this._params({
      entity_id: entityId
    }));
    return response.result;
  };

  /**
   * Batch delete entities from this DB Collection.
   * @param {Array<number>} ids - Array of entity IDs to delete
   * @returns {Promise<Array>} Array of results with success/error per item
   */
  DbCollectionClient.prototype.batchDelete = async function(ids) {
    if (!Array.isArray(ids) || ids.length === 0) {
      throw new Error('ids must be a non-empty array');
    }
    var response = await this._pt.action('db_batch_delete', this._params({
      ids: ids
    }));
    return response.result;
  };

  console.log('PrimeThink library loaded. Use pt.action(actionName, params) to call server actions.');
})();
