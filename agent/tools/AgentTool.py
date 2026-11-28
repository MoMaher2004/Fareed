import asyncio
import json
from copy import deepcopy


def _text(value):
    return value if isinstance(value, str) else json.dumps(
        value, ensure_ascii=False, default=str
    )


def _build_history(system_message, history, user_message):
    messages = []
    if system_message is not None:
        if isinstance(system_message, dict):
            if system_message.get("role") != "system":
                raise ValueError("system_message must have role='system'")
            messages.append(deepcopy(system_message))
        elif isinstance(system_message, str):
            messages.append({"role": "system", "content": system_message})
        else:
            raise TypeError("system_message must be a string or system message")

    if history is not None:
        if isinstance(history, (str, dict)):
            history = [history]
        if not isinstance(history, list):
            raise TypeError("history must be a string, message or list of messages")
        for item in history:
            if isinstance(item, str):
                messages.append({"role": "user", "content": item})
            elif isinstance(item, dict) and item.get("role") in {
                "system", "user", "assistant", "tool"
            }:
                messages.append(deepcopy(item))
            else:
                raise ValueError("Invalid history message")

    if user_message is not None:
        messages.append({"role": "user", "content": _text(user_message)})
    if not any(m.get("role") == "user" for m in messages):
        raise ValueError("Provide user_message or a user message in history")
    return messages


def _merge_schemas(current, incoming):
    """Merge function schemas by name, without modifying caller-owned lists."""
    result = {s["function"]["name"]: deepcopy(s) for s in current}
    for schema in incoming:
        if schema.get("type") != "function":
            raise ValueError("Only function tool schemas are supported")
        name = schema["function"]["name"]
        result.setdefault(name, deepcopy(schema))
    return list(result.values())


async def start_chat_loop(
    system_message: str | dict | None = None,
    history: str | dict | list | None = None,
    user_message=None,
    model_name: str = "gpt-5.6-luna",
    effort: str = "none",
    tools_schema: list | None = None,
    allow_dynamic_tools: bool = True,
    max_rounds: int = 12,
    timeout: float = 180,
) -> str:
    """Run an independent agent until a final text response is returned.

    Tools use the existing Tool.request_tool permission checks. Tools requiring
    human approval are denied in unattended automations; no automatic approval.
    Provider errors, timeouts and exhausted rounds raise exceptions.
    """
    # Local imports avoid a new circular dependency with tools/__init__.py.
    from llms.LLMClient import LLMClient
    from tools.Tool import Tool

    if not isinstance(max_rounds, int) or max_rounds < 1:
        raise ValueError("max_rounds must be a positive integer")
    if timeout <= 0:
        raise ValueError("timeout must be positive")

    client = LLMClient(model_name=model_name, reasoning_effort=effort)
    if effort not in client.model.efforts:
        raise ValueError(f"Unsupported effort {effort!r} for {model_name}")

    messages = _build_history(system_message, history, user_message)
    schemas = _merge_schemas([], tools_schema or [])
    if not allow_dynamic_tools:
        schemas = [s for s in schemas if s["function"]["name"] != "tools_pack"]
    if not client.model.tool_usage:
        if schemas:
            raise ValueError(f"{model_name} does not support tools")
    elif allow_dynamic_tools:
        schemas = _merge_schemas(schemas, [Tool.tools_pack_schema()])

    async def run():
        nonlocal schemas
        for _ in range(max_rounds):
            response = await client.chat(history=messages, tools_schema=schemas)

            # AbstractModel.chat returns a dict on API errors, a Choice otherwise.
            if isinstance(response, dict):
                raise RuntimeError(response.get("content", "LLM request failed"))

            message = response.message
            if response.finish_reason == "stop":
                if message.content is None:
                    raise RuntimeError("Model returned no final text")
                return message.content

            if response.finish_reason != "tool_calls":
                raise RuntimeError(f"Unexpected finish reason: {response.finish_reason}")

            calls = message.tool_calls or []
            if not calls:
                raise RuntimeError("Model requested tools but returned no calls")

            # Keep canonical OpenAI message format and original JSON arguments.
            assistant_message = {
                "role": "assistant",
                "content": message.content,
                "tool_calls": [
                    {
                        "id": tc.id,
                        "type": "function",
                        "function": {
                            "name": tc.function.name,
                            "arguments": tc.function.arguments,
                        },
                    }
                    for tc in calls
                ],
            }
            reasoning = getattr(message, "reasoning_content", None)
            if reasoning is not None:
                assistant_message["reasoning_content"] = reasoning
            messages.append(assistant_message)

            # Only tools exposed to the model in this round may be called.
            allowed = {s["function"]["name"] for s in schemas}
            for tc in calls:
                name = tc.function.name
                try:
                    if name not in allowed:
                        raise ValueError(f"Tool not available: {name}")
                    arguments = json.loads(tc.function.arguments)
                    if not isinstance(arguments, dict):
                        raise ValueError("Tool arguments must be a JSON object")

                    result = await Tool.request_tool(
                        modelName=client.model.name,
                        tool_call_id=tc.id,
                        tool_name=name,
                        arguments=arguments,
                        schema=schemas,
                    )
                    status = result.get("status")
                    if status == "waiting approval":
                        result = {
                            "status": "denied",
                            "content": "Human approval is unavailable in automation",
                        }
                    elif status == "success" and result.get("tools_schema"):
                        if allow_dynamic_tools and name == "tools_pack":
                            schemas = _merge_schemas(schemas, result["tools_schema"])
                    content = _text({
                        "status": result.get("status"),
                        "content": result.get("content"),
                    })
                except Exception as exc:
                    content = _text({"status": "error", "content": str(exc)})

                messages.append({
                    "role": "tool",
                    "tool_call_id": tc.id,
                    "content": content,
                })

        raise RuntimeError(f"Agent exceeded {max_rounds} LLM rounds")

    # Cooperative timeout; a blocking synchronous tool can delay cancellation.
    return await asyncio.wait_for(run(), timeout=timeout)
