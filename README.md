# reachable-url

[![Last version](https://img.shields.io/github/v/tag/Kikobeats/reachable-url?style=flat-square)](https://github.com/Kikobeats/reachable-url/releases)
[![Coverage Status](https://img.shields.io/coverallsCoverage/github/Kikobeats/reachable-url?style=flat-square)](https://coveralls.io/github/Kikobeats/reachable-url)
[![NPM Status](https://img.shields.io/npm/dm/reachable-url?style=flat-square)](https://www.npmjs.com/package/reachable-url)

> Given an URL, it resolves as fast as possible, performing a GET without downloading the body.

## Install

```bash
$ npm install reachable-url --save
```

## Usage

```js
const reachableUrl = require('reachable-url')

reachableUrl.isReachable(await reachableUrl('https://google.com')) // => true
```

## API

### reachableUrl(input, [options])

#### url

*Required*<br>
Type: `string`

The target URL to be resolved.

#### options

Same as [got 16 options](https://github.com/sindresorhus/got#documentation). `timeout` and `retry` also accept a number, for `timeout.request` and `retry.limit`. An option got does not know resolves as a `404`, so check the names when upgrading. Downloaded bytes come as a `Buffer`, so `responseType` and `resolveBodyOnly` have no effect. `body` is `undefined` when none was downloaded, and whatever an `afterResponse` hook sets is kept, except that a `Uint8Array` is returned as a `Buffer`. `rawBody` is only set when the whole body was asked for, by `cache`, `maxBody: Infinity`, `hooks.afterResponse` or `hooks.init`. A stream or iterator request body can be sent once, so it is only retried when a `beforeRetry` hook sets a new one.

Plus:

##### maxBody

Type: `number`<br>
Default: `0`

How many bytes of the body to keep when the download would otherwise be cancelled. A non-negative integer or `Infinity`; anything else throws.

The default answers reachability from the status and headers alone, never reading a body. Ask for more when the bytes themselves decide something:

```js
// one byte is enough to tell an image from an HTML error page served as one
const response = await reachableUrl('https://example.com/favicon.png', { maxBody: 1 })
response.body[0] === 60 // => `<`, so the server answered with markup
```

Asking for more than one byte drops the `Range` header, since a server that honors it would answer with just that byte. `Infinity` is the extreme of that, and keeps the whole entity:

```js
const response = await reachableUrl('https://example.com/favicon.svg', { maxBody: Infinity })
response.body // => the whole entity
```

Passing `cache` keeps the whole body too, since a cache entry is only written once the body has been read in full:

```js
const cache = new Map()
const response = await reachableUrl('https://example.com/video.mp4', { cache })
response.body // => the whole entity, so it can be cached
```

`hooks.afterResponse` keeps the whole body as well, since the hooks receive a response that has been read. So does `hooks.init`, since it can add either of the two. Whole means everything the server sends: the default `Range` still applies unless `maxBody` is greater than `1`, so a server that honors it answers with one byte.

#### returns

The [got response](https://github.com/sindresorhus/got#response), plus `requestUrl`, `redirectUrls`, `redirectStatusCodes` and the `followRedirect` in effect.

By default the request asks for a single byte (`Range: bytes=0-0`, which [`maxBody`](#maxbody) drops when it wants more). When a server ignores that and starts sending the whole entity, the download is cancelled: the status and headers already say whether the URL is reachable, so `body` is `undefined` on those responses unless [`maxBody`](#maxbody) asked for some of it.

A `206` that did answer the range is reported as the `200` it stands for, with `content-length` taken from a numeric `content-range` total. An unknown total (`bytes 0-0/*`) is left as a `206`.

### reachableUrl.isReachable(response)

#### response

*Required*<br>
Type: `object`

The response returned by `reachableUrl`, which echoes back `followRedirect` so it can be handed straight over.

A URL is reachable when the response is a final 2xx.

A redirect status is the final answer only when redirects were not being followed:

```js
const response = await reachableUrl('https://example.com', { followRedirect: false })
reachableUrl.isReachable(response) // => true, the 3xx is the destination
```

With redirect following on (the default), a 3xx is the hop the follow stopped at (a `beforeRedirect` hook threw, `maxRedirects` ran out), meaning the URL was never reached:

```js
const response = await reachableUrl('https://example.com', {
  hooks: { beforeRedirect: [() => { throw new Error('refused') }] }
})
reachableUrl.isReachable(response) // => false
```

A partial object missing `followRedirect` is judged as if redirects were being followed, so a bare `{ statusCode: 302 }` is unreachable.

## License

**reachable-url** © [Kiko Beats](https://kikobeats.com), released under the [MIT](https://github.com/Kikobeats/reachable-url/blob/master/LICENSE.md) License.<br>
Authored and maintained by Kiko Beats with help from [contributors](https://github.com/Kikobeats/reachable-url/contributors).

> [kikobeats.com](https://kikobeats.com) · GitHub [Kiko Beats](https://github.com/Kikobeats) · X [@Kikobeats](https://x.com/Kikobeats)
