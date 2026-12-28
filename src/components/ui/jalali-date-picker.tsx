"use client";

import { useEffect } from "react";
import DatePicker from "react-multi-date-picker";
import persian from "react-date-object/calendars/persian";
import persian_fa from "react-date-object/locales/persian_fa";
import { Input } from "@/components/ui/input";

interface JalaliDatePickerProps {
    value: string;
    onChange: (value: string) => void;
    placeholder?: string;
    disabled?: boolean;
    className?: string;
}

export function JalaliDatePicker({ value, onChange, placeholder, disabled, className }: JalaliDatePickerProps) {
    const handleChange = (dateObj: any) => {
        if (!dateObj) {
            onChange("");
            return;
        }
        const jsDate: Date = dateObj.toDate ? dateObj.toDate() : new Date(dateObj);
        const y = jsDate.getFullYear();
        const m = String(jsDate.getMonth() + 1).padStart(2, "0");
        const d = String(jsDate.getDate()).padStart(2, "0");
        onChange(`${y}-${m}-${d}`);
    };

    // Radix Dialog marks portaled siblings as aria-hidden, which disables pointer events.
    // Remove that attribute from the date picker's portaled container so it stays usable.
    useEffect(() => {
        if (typeof document === "undefined") return;
        const fix = (node: Element) => {
            const style = (node as HTMLElement).style;
            if (style && style.zIndex === "9999") {
                node.removeAttribute("aria-hidden");
                node.removeAttribute("data-aria-hidden");
                (node as HTMLElement).style.pointerEvents = "auto";
            }
        };
        const observer = new MutationObserver((mutations) => {
            for (const m of mutations) {
                m.addedNodes.forEach((n) => {
                    if (n instanceof Element) {
                        fix(n);
                        n.querySelectorAll?.("*").forEach(fix);
                    }
                });
                if (m.target instanceof Element) fix(m.target);
            }
        });
        observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["style", "aria-hidden", "data-aria-hidden"] });
        // Fix any existing
        document.querySelectorAll("*").forEach(fix);
        return () => observer.disconnect();
    }, []);

    return (
        <>
            <style>{`[aria-hidden="true"][style*="z-index: 9999"], [data-aria-hidden="true"][style*="z-index: 9999"] { pointer-events: auto !important; }`}</style>
            <DatePicker
                calendar={persian}
                locale={persian_fa}
                portal
                portalTarget={typeof document !== "undefined" ? document.body : undefined}
                zIndex={9999}
                value={value ? new Date(value + "T00:00:00") : undefined}
                onChange={handleChange}
                disabled={disabled}
                inputClass={className ?? "w-full"}
                render={(value, openCalendar) => (
                    <Input
                        value={value as string}
                        onClick={openCalendar}
                        onChange={() => {}}
                        placeholder={placeholder}
                        disabled={disabled}
                        className={className}
                        readOnly
                    />
                )}
            />
        </>
    );
}