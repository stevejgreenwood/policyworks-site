/* PolicyWorks availability (31 Dec 2026). Vanilla JS, no dependencies.
 *
 * Reads /data/availability.json and shows a listing when either:
 *   status is "live" and verified is true, or
 *   status is "manual_verified" and manualVerifiedAt is set (Sales confirmed it,
 *   even if the automated check cannot pass).
 * Direct (Stripe) is shown for every product with "direct": true, linking to the
 * product's own page.
 *
 * Works on three kinds of page, found by what is in the DOM:
 *   #product-grid     the catalogue (products/index.html)
 *   body[data-product-slug]  a product page (products/<slug>/)
 *   #channel-grid     Where to buy (where-to-buy/)
 *
 * All data goes into the page with textContent or setAttribute. Nothing from
 * the data file is inserted as HTML.
 */
(function () {
  "use strict";

  var DATA_URL = "/data/availability.json";
  var NEW_TAB = " (opens in a new tab)";
  var dataPromise = null;

  function loadData() {
    if (!dataPromise) {
      dataPromise = fetch(DATA_URL, { cache: "no-cache" }).then(function (res) {
        if (!res.ok) throw new Error("HTTP " + res.status);
        return res.json();
      });
    }
    return dataPromise;
  }

  function el(tag, attrs, text) {
    var node = document.createElement(tag);
    if (attrs) {
      Object.keys(attrs).forEach(function (key) {
        if (key === "class") node.className = attrs[key];
        else node.setAttribute(key, attrs[key]);
      });
    }
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  // Only http and https links are used. Anything else is dropped.
  function safeUrl(value) {
    if (typeof value !== "string" || value === "") return null;
    try {
      var u = new URL(value, window.location.href);
      return u.protocol === "https:" || u.protocol === "http:" ? u.href : null;
    } catch (e) {
      return null;
    }
  }

  function safeColor(value) {
    return typeof value === "string" && /^#[0-9a-fA-F]{6}$/.test(value) ? value : "#0B6B4F";
  }

  function monogram(channel) {
    var m = channel && (channel.mark || channel.name) ? String(channel.mark || channel.name) : "";
    return m.slice(0, 3);
  }

  function index(data) {
    var channels = Array.isArray(data.channels) ? data.channels : [];
    var byId = {};
    channels.forEach(function (c) { byId[c.id] = c; });
    return {
      channels: channels,
      byId: byId,
      products: Array.isArray(data.products) ? data.products : [],
      lastChecked: data.lastChecked || null
    };
  }

  function isShown(listing) {
    if (!listing) return false;
    if (listing.status === "live" && listing.verified === true) return true;
    return listing.status === "manual_verified" &&
      typeof listing.manualVerifiedAt === "string" && listing.manualVerifiedAt !== "";
  }

  // Everything a buyer may see for one product: Direct first, then channels in data order.
  function visibleListings(product, idx) {
    var out = [];
    var directUrl = safeUrl(product.page);
    if (product.direct && directUrl) {
      out.push({
        id: "direct",
        channel: idx.byId.direct || { id: "direct", name: "Direct (Stripe)", mark: "D", color: "#0B6B4F" },
        url: directUrl
      });
    }
    idx.channels.forEach(function (ch) {
      if (ch.id === "direct") return;
      var listing = product.listings ? product.listings[ch.id] : null;
      var url = listing && isShown(listing) ? safeUrl(listing.url) : null;
      if (url) out.push({ id: ch.id, channel: ch, url: url });
    });
    return out;
  }

  // Link labels read as plain sentences. Channels named "Use in ..." (for example
  // "Use in Zapier") read "Use in Zapier for <tool>"; the rest read "View <tool> on <channel>".
  function openLabel(channelName, productName) {
    var name = String(channelName || "");
    if (name.indexOf("Use in ") === 0) return name + " for " + productName + NEW_TAB;
    return "View " + productName + " on " + name + NEW_TAB;
  }

  // Channels that are invite-only for now. A product page with one of these shown gets a note.
  var INVITE_ONLY_CHANNELS = { zapier: true };

  // Compact pill: monogram plus channel name. Links open in a new tab.
  function badge(item, productName, small) {
    var cls = "chan-badge" + (small ? " chan-badge--sm" : "") + (item.id === "direct" ? " chan-badge--direct" : "");
    var a = el("a", {
      class: cls,
      href: item.url,
      target: "_blank",
      rel: "noopener",
      "aria-label": openLabel(item.channel.name, productName)
    });
    a.style.setProperty("--chan", safeColor(item.channel.color));
    a.appendChild(el("span", { class: "chan-mark", "aria-hidden": "true" }, monogram(item.channel)));
    a.appendChild(el("span", { class: "chan-name" }, item.channel.name));
    return a;
  }

  // ---------------------------------------------------------------- catalogue

  function decorateCatalogue(idx) {
    var grid = document.getElementById("product-grid");
    if (!grid) return;
    var byPage = {};
    idx.products.forEach(function (p) { if (p.page) byPage[p.page] = p; });

    grid.querySelectorAll(":scope > article.card").forEach(function (card) {
      var link = card.querySelector("a.card-link");
      var product = link ? byPage[link.getAttribute("href")] : null;
      if (!product) return;
      var items = visibleListings(product, idx);
      if (!items.length) return;

      var row = el("div", {
        class: "avail-row avail-row--card",
        role: "group",
        "aria-label": "Available on: " + product.name
      });
      row.appendChild(el("span", { class: "avail-label", "aria-hidden": "true" }, "Available on"));
      items.forEach(function (item) { row.appendChild(badge(item, product.name, true)); });

      var foot = card.querySelector(".card-foot");
      if (foot) card.insertBefore(row, foot);
      else card.appendChild(row);

      // One Glama link per card: the Glama badge replaces the old text link.
      if (items.some(function (i) { return i.id === "glama"; })) {
        var old = card.querySelector(".glama-link-wrap");
        if (old) old.parentNode.removeChild(old);
      }
    });
  }

  // ---------------------------------------------------------------- product page

  function renderProductPage(idx, slug) {
    var product = idx.products.find(function (p) { return p.slug === slug; });
    var slot = document.getElementById("avail-slot");
    if (!product || !slot) return;
    var items = visibleListings(product, idx);
    slot.textContent = "";
    items.forEach(function (item) { slot.appendChild(badge(item, product.name, false)); });
    if (!items.length) {
      slot.appendChild(el("p", { class: "avail-note" }, "No listings are live yet for this tool."));
    }

    // One invite-only note after the buttons. The static page may already carry it (for buyers without JavaScript).
    var invite = items.filter(function (item) { return INVITE_ONLY_CHANNELS[item.id]; })[0];
    var note = document.getElementById("avail-invite");
    if (invite) {
      if (!note) {
        note = el("p", { id: "avail-invite", class: "avail-note" });
        slot.parentNode.insertBefore(note, slot.nextSibling);
      }
      note.textContent = invite.channel.name + " is invite-only for now.";
    } else if (note) {
      note.parentNode.removeChild(note);
    }
  }

  // ---------------------------------------------------------------- where to buy

  function liveProductsFor(channel, idx) {
    return idx.products.filter(function (p) {
      var listing = p.listings ? p.listings[channel.id] : null;
      return isShown(listing) && safeUrl(listing.url);
    });
  }

  function productLink(product) {
    return el("a", { href: "/products/" + encodeURIComponent(product.slug) + "/" }, product.name);
  }

  function channelCard(channel, idx) {
    var live = liveProductsFor(channel, idx);
    var card = el("article", {
      class: "channel-card" + (live.length ? "" : " is-soon"),
      "aria-labelledby": "channel-" + channel.id
    });

    var heading = el("h3", { id: "channel-" + channel.id });
    var pill = el("span", { class: "chan-badge chan-badge--static" });
    pill.style.setProperty("--chan", safeColor(channel.color));
    pill.appendChild(el("span", { class: "chan-mark", "aria-hidden": "true" }, monogram(channel)));
    pill.appendChild(el("span", { class: "chan-name" }, channel.name));
    heading.appendChild(pill);
    card.appendChild(heading);

    if (channel.kind) card.appendChild(el("span", { class: "channel-kind" }, channel.kind));
    if (channel.description) card.appendChild(el("p", null, channel.description));

    if (!live.length) {
      card.appendChild(el("p", { class: "soon" }, "Listings coming soon"));
      return card;
    }

    var details = el("details");
    if (live.length <= 6) details.setAttribute("open", "");
    details.appendChild(el("summary", null, live.length + (live.length === 1 ? " tool" : " tools") + " listed"));
    var list = el("ul", { class: "prod-list" });
    live.forEach(function (product) {
      var listing = product.listings[channel.id];
      var li = el("li");
      li.appendChild(productLink(product));
      li.appendChild(el("a", {
        href: safeUrl(listing.url),
        target: "_blank",
        rel: "noopener",
        "aria-label": openLabel(channel.name, product.name)
      }, "Listing"));
      list.appendChild(li);
    });
    details.appendChild(list);
    card.appendChild(details);

    var home = safeUrl(channel.homepage);
    if (home) {
      var links = el("p", { class: "channel-links" });
      links.appendChild(el("a", {
        href: home,
        target: "_blank",
        rel: "noopener",
        "aria-label": "Visit " + channel.name + NEW_TAB
      }, "Visit " + channel.name));
      card.appendChild(links);
    }
    return card;
  }

  function directItem(product) {
    var li = el("li");
    li.appendChild(productLink(product));
    if (product.code) li.appendChild(el("span", { class: "product-code" }, product.code));
    return li;
  }

  function renderWhereToBuy(idx) {
    var directList = document.getElementById("direct-list");
    if (directList) {
      directList.textContent = "";
      idx.products.filter(function (p) { return p.direct; }).forEach(function (p) {
        directList.appendChild(directItem(p));
      });
    }

    var grid = document.getElementById("channel-grid");
    if (grid) {
      grid.textContent = "";
      idx.channels.forEach(function (ch) {
        if (ch.id === "direct") return;
        grid.appendChild(channelCard(ch, idx));
      });
    }

    var checked = document.getElementById("checked-note");
    if (checked && idx.lastChecked) {
      var when = new Date(idx.lastChecked);
      if (!isNaN(when.getTime())) {
        checked.textContent = "Listings last checked " +
          when.toLocaleDateString("en-AU", { day: "numeric", month: "long", year: "numeric" }) + ".";
      }
    }
  }

  // ---------------------------------------------------------------- start

  function showStatus(message) {
    var status = document.getElementById("avail-status");
    if (status) status.textContent = message;
  }

  function init() {
    var slug = document.body ? document.body.getAttribute("data-product-slug") : null;
    var isCatalogue = !!document.getElementById("product-grid");
    var isWhereToBuy = !!document.getElementById("channel-grid");
    if (!slug && !isCatalogue && !isWhereToBuy) return;

    loadData().then(function (data) {
      var idx = index(data);
      if (slug) renderProductPage(idx, slug);
      if (isCatalogue) decorateCatalogue(idx);
      if (isWhereToBuy) renderWhereToBuy(idx);
    }).catch(function () {
      // The static links on the page still work. Say so where a buyer will see it.
      if (slug) showStatus("Live listings could not be loaded. The product page button above always works.");
    });
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
