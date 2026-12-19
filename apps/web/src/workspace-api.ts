import { useEffect, useRef, useState } from "react";
import { requestTimeout } from "./request-timeout";

export class ApiError extends Error {
  readonly status: number;
  constructor(status: number) {
    super("Workspace request failed");
    this.status = status;
  }
}

export async function request<T>(
  path: string,
  body?: object,
  signal?: AbortSignal,
): Promise<T> {
  const timeout = requestTimeout(10_000, signal);
  try {
    const response = await fetch(path, {
      cache: "no-store",
      redirect: "error",
      signal: timeout.signal,
      ...(body && {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      }),
    });
    if (!response.ok) throw new ApiError(response.status);
    return await response.json();
  } finally {
    timeout.dispose();
  }
}

export function errorMessage(error: unknown, context?: "file" | "member") {
  if (error instanceof ApiError) {
    switch (error.status) {
      case 400:
        return context === "file"
          ? "请输入有效的相对文件路径。"
          : "输入格式有误，请检查后重试。";
      case 401:
        return "登录已过期，请重新登录。";
      case 403:
        return "当前账号没有执行此操作的权限。";
      case 404:
        if (context === "file")
          return "文件已不存在或访问权限已变更，请刷新文件列表。";
        return context === "member"
          ? "找不到该 GitHub 用户。请确认用户名，并请对方先登录一次 WeForge。"
          : "无法访问这个工作区。请向所有者确认链接和成员权限。";
      case 409:
        if (context === "file")
          return "路径已被占用，或文件已被修改。请刷新文件列表、核对路径后重试。";
        return context === "member"
          ? "无法修改此成员的权限，请确认账号以及所有者身份。"
          : "同名文件已存在。";
    }
  }
  return "请求失败，请检查网络和服务状态后重试。";
}

export function useResource<T>(path: string) {
  const [data, storeData] = useState<T>();
  const [error, setError] = useState<Error>();
  const [version, setVersion] = useState(0);
  const pending = useRef<AbortController | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    pending.current = controller;
    request<T>(path, undefined, controller.signal).then(
      (value) => {
        if (!controller.signal.aborted) {
          pending.current = null;
          storeData(value);
          setError(undefined);
        }
      },
      (reason: Error) => {
        if (!controller.signal.aborted) {
          pending.current = null;
          setError(reason);
          if (
            reason instanceof ApiError &&
            [401, 403, 404].includes(reason.status)
          )
            storeData(undefined);
        }
      },
    );
    return () => controller.abort();
  }, [path, version]);
  return {
    data,
    setData(update: Parameters<typeof storeData>[0]) {
      // An earlier refresh can complete after a confirmed move or deletion.
      // Restart that read so it cannot reintroduce the old path or membership.
      if (pending.current) {
        pending.current.abort();
        setVersion((value) => value + 1);
      }
      storeData(update);
      setError(undefined);
    },
    error,
    refresh: () => setVersion((value) => value + 1),
  };
}
