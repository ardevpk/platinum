// Inference: models from China, zero data retention. Sources: docs/inference.md
// (base URL, auth, scopes, quickstart, streaming, tools, vision, reasoning,
// model fields, usage and billing, early access) and apps/api/src/
// inferenceModels.ts (the two models, prices, context, max output, efforts;
// one fixed price at the maker's list rate; every upstream zero-retention,
// a new host only after its subprocessor notice). No open-weights claim.

import { Call, Code, H2 } from './prose';

export default function Inference() {
  return (
    <>
      <H2 id="why">Why inference, here</H2>
      <p>
        An agent in a sandbox spends most of its life doing two things: running code on its computer, and asking a model what to do
        next. Until now the second half lived somewhere else, with another account, another key, another bill and another set of
        questions about where your prompts go. Platinum Inference puts it next to the sandboxes: the same organization, the same API
        keys system, the same prepaid credits, the same spend limits.
      </p>
      <p>
        It is deliberately narrow. Two models, chosen for agent work; one OpenAI-compatible API, so every client and framework already
        works; one fixed price per model; and zero data retention on every request.
      </p>

      <H2 id="models">The two models</H2>
      <p>Both come from Chinese labs: DeepSeek’s V4.1 Flash and Z.ai’s GLM 5.3 Flash.</p>
      <div className="tbl"><table>
        <thead><tr><th>Model</th><th>Context</th><th>Max output</th><th>Vision</th><th>Reasoning effort</th></tr></thead>
        <tbody>
          <tr><td><code>deepseek-v4.1-flash</code><br />DeepSeek</td><td className="num">1M</td><td className="num">65,536</td><td>yes</td><td className="num">none · low · high · max</td></tr>
          <tr><td><code>glm-5.3-flash</code><br />Z.ai</td><td className="num">1M</td><td className="num">65,536</td><td>yes</td><td className="num">low · high · max</td></tr>
        </tbody>
      </table></div>
      <p>
        Both call tools, both read images in user messages, and both accept <code>reasoning_effort</code>. Lower effort answers faster
        with fewer reasoning tokens; reasoning tokens are output tokens and are billed as such, and the reasoning text comes back in
        <code> message.reasoning_content</code>. A million-token context means an agent can carry a whole repository, a long tool
        history or a large document set in one request.
      </p>

      <H2 id="retention">Zero data retention</H2>
      <p>
        Prompts and outputs are never stored or used for training. That is a property of the routing, not a setting you have to find.
        Every upstream that serves these models for Platinum is a zero-data-retention host. Where a model is reached through an
        aggregator, the request is confined to an explicit pool of endpoints with retention off and data collection denied, and a new
        host joins that pool only after the subprocessor notice period has run, so it never sees customer data before you could know it
        exists.
      </p>
      <p>
        The model list says so on every entry: <code>zdr: true</code> and <code>data_collection: "deny"</code>. And nothing a caller
        receives names or fingerprints the host that served it: you see the public model id and Platinum’s price, never an upstream’s.
      </p>
      <Call title="What that means for an agent">An agent can send a customer’s code, a private document or a production log to a model without that data being kept on the other side. The model is a function, not a recipient.</Call>

      <H2 id="price">One price, every hour</H2>
      <p>
        Each model has one fixed price per token, at every hour of the day: the model maker’s standard list price, with no peak and
        off-peak split. Input, cached input and output are priced separately, as every provider does:
      </p>
      <div className="tbl"><table>
        <thead><tr><th>Model</th><th>Input</th><th>Cached input</th><th>Output</th></tr></thead>
        <tbody>
          <tr><td>DeepSeek V4.1 Flash</td><td className="num">$0.30</td><td className="num">$0.006</td><td className="num">$1.20</td></tr>
          <tr><td>GLM 5.3 Flash</td><td className="num">$0.15</td><td className="num">$0.03</td><td className="num">$0.50</td></tr>
        </tbody>
      </table></div>
      <p style={{ fontFamily: 'var(--mono)', fontSize: 12, color: 'var(--mute)' }}>USD per 1M tokens.</p>
      <p>
        Cached input is the part of a prompt the model served from its prompt cache. Keep a long, stable prefix (system prompt, tool
        definitions, reference documents) at the start of your messages and most of an agent loop’s input lands at the cached rate.
        Every response carries <code>usage.cost</code> in US dollars, so an agent can account for its own spend as it goes; a stream
        carries it on its final usage chunk. An aborted stream is billed for the tokens it produced, and nothing more.
      </p>

      <H2 id="use">Using it</H2>
      <p>Any OpenAI client works. Set the base URL and a Platinum key with the <code>inference</code> scope:</p>
      <Code label="Python" lang="python">{`
import os
from openai import OpenAI

client = OpenAI(
    base_url="https://api.platinum.dev/v1/inference",
    api_key=os.environ["PLATINUM_API_KEY"],
)

completion = client.chat.completions.create(
    model="deepseek-v4.1-flash",
    messages=[{"role": "user", "content": "What is 2 + 2? Answer with the number only."}],
)
print(completion.choices[0].message.content)
print(completion.usage)  # includes \`cost\` in USD
`}</Code>
      <Code label="Create a key" lang="bash">{`
pt key create --name inference --scope inference
`}</Code>
      <p>
        Streaming, tool calls and images work exactly as in the OpenAI API. <code>GET /v1/inference/models</code> lists the models your
        organization can call, with their context, output limit, prices and capabilities, and <code>GET /v1/inference/usage</code>
        returns totals, a per-model split and an hourly or daily series. The dashboard’s Inference tab shows the same, with a playground.
      </p>

      <H2 id="stream">Streaming and tools</H2>
      <p>
        Agents stream. Set <code>stream: true</code> and the response is server-sent events ending in <code>data: [DONE]</code>; ask
        for <code>stream_options.include_usage</code> and the final chunk carries the usage, cost included. Lines starting with a colon
        are keepalive comments, which every SSE client already skips.
      </p>
      <Code label="Stream, with the cost at the end" lang="python">{`
stream = client.chat.completions.create(
    model="glm-5.3-flash",
    messages=[{"role": "user", "content": "Count from 1 to 5."}],
    stream=True,
    stream_options={"include_usage": True},
)
for chunk in stream:
    if chunk.choices and chunk.choices[0].delta.content:
        print(chunk.choices[0].delta.content, end="")
    if chunk.usage:
        print("\\ncost:", chunk.usage.cost)
`}</Code>
      <p>
        Tools are passed exactly as in the OpenAI API, and the result goes back as a <code>tool</code> message. Images are an
        <code> image_url</code> content part, either an <code>https://</code> URL or a <code>data:</code> URL. Nothing is
        Platinum-specific beyond the base URL and the key.
      </p>

      <H2 id="choose">Choosing between them</H2>
      <p>
        The two models overlap on the essentials: a million tokens of context, 65,536 tokens of output, tools, vision and reasoning
        control. They differ in two practical ways. GLM 5.3 Flash costs about half as much per token on input and less than half on
        output. DeepSeek V4.1 Flash accepts <code>reasoning_effort: "none"</code>, which turns reasoning off for calls that need a quick,
        direct answer, and its cached input is the cheapest token on the list. A sensible default is to start on GLM for high-volume
        loops and reach for DeepSeek where a step needs no reasoning at all or leans hard on a cached prefix; then let your own evals
        decide.
      </p>

      <H2 id="usage">Watching usage</H2>
      <p>
        <code>GET /v1/inference/usage</code> returns your organization’s totals, a per-model split and a time series: hourly up to 48
        hours, daily beyond. It is the same data the dashboard charts, so an orchestrator can watch a fleet’s model spend the same way
        it watches sandbox usage.
      </p>
      <Code label="Last 24 hours" lang="bash">{`
curl "https://api.platinum.dev/v1/inference/usage?hours=24" \\
  -H "Authorization: Bearer $PLATINUM_API_KEY"
`}</Code>

      <H2 id="inside">Calling it from inside a sandbox</H2>
      <p>
        The agent that needs a model usually runs in a sandbox, and that raises the obvious question: where does the API key live? It
        should not live in the sandbox at all. Store the Platinum key as a secret bound to the API host, attach it to the sandbox, and
        the egress proxy writes the header on the way out. The agent calls the base URL normally; the key never enters the VM, never
        lands in a snapshot, and is revoked for that one sandbox by unbinding it.
      </p>
      <Code label="A model key the agent never holds" lang="bash">{`
printf 'Bearer %s' "$PLATINUM_API_KEY" | \\
  pt secret create platinum-inference --allow api.platinum.dev --header authorization
pt sandbox create -t my-agent --secret platinum-inference
`}</Code>
      <p>
        Combined with an egress allowlist, that gives an agent exactly one way to think (the model) and a short list of places to act,
        with nothing worth stealing inside the box.
      </p>

      <H2 id="access">Early access</H2>
      <p>
        Inference is in early access. An organization without access gets <code>404</code> or <code>403 inference_not_enabled</code>;
        request access and tell us which models and what volume you need. Usage is charged from the same credits as your sandboxes, and
        the same spend limits apply: an organization or member over its limit gets <code>402</code>, with every read still open.
      </p>
      <p>
        Two models is a start. The rule for adding more is the same as for these two: zero retention on every request, one fixed
        price, and a reason an agent would want it.
      </p>
    </>
  );
}
