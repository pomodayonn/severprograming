import { useLayoutEffect, useRef, useState } from "react";

/** 画面内の重複実行を同期的に拒否し、古い処理による解除も防止する。 */
export function createOperationGate()
{
    let mounted = false;
    let current: symbol | null = null;
    return {
        activate()
        {
            mounted = true;
        },
        deactivate()
        {
            mounted = false;
            current = null;
        },
        begin(): symbol | null
        {
            if (!mounted || current !== null)
            {
                return null;
            }
            current = Symbol("screen-operation");
            return current;
        },
        active(token: symbol)
        {
            return mounted && current === token;
        },
        finish(token: symbol)
        {
            if (!mounted || current !== token)
            {
                return false;
            }
            current = null;
            return true;
        },
    };
}

/** 画面破棄・遷移予約後の応答を採用しない。開始済み通信は取り消さない。 */
export function useScreenOperation(isCurrentView: () => boolean)
{
    const gate = useRef(createOperationGate()).current;
    const [busy, setBusy] = useState(false);
    useLayoutEffect(() =>
    {
        gate.activate();
        return () => gate.deactivate();
    }, [gate]);
    return {
        busy,
        begin()
        {
            if (!isCurrentView())
            {
                return null;
            }
            const token = gate.begin();
            if (token !== null)
            {
                setBusy(true);
            }
            return token;
        },
        active(token: symbol)
        {
            return gate.active(token) && isCurrentView();
        },
        finish(token: symbol)
        {
            if (gate.finish(token))
            {
                setBusy(false);
            }
        },
    };
}
