import {
  type ButtonHTMLAttributes,
  type ReactNode,
  type SelectHTMLAttributes,
  useEffect,
  useRef,
  useState,
} from "react";

import {
  CheckIcon,
  ChevronDownIcon,
  CircleAlertIcon,
  CopyIcon,
} from "lucide-react";
import { browser } from "wxt/browser";

const BUTTON_VARIANTS = {
  default: "bg-primary text-primary-foreground hover:bg-primary/90",
  destructive:
    "bg-destructive text-destructive-foreground hover:bg-destructive/90",
  outline: "border border-input bg-background hover:bg-accent",
  ghost: "hover:bg-accent",
  link: "text-foreground underline-offset-4 hover:underline",
};

const BUTTON_SIZES = {
  default: "h-8 px-3",
  sm: "h-7 px-2.5 text-xs",
  /** Full width, for the popup's main actions */
  wide: "h-9 w-full px-3",
  icon: "size-8",
  inline: "h-auto p-0 text-xs",
};

/** The popup's buttons. Sizes are whole classes rather than overrides, so nothing has to merge Tailwind classes */
export function Button({
  variant = "default",
  size = "default",
  className = "",
  ...props
}: ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: keyof typeof BUTTON_VARIANTS;
  size?: keyof typeof BUTTON_SIZES;
}) {
  return (
    <button
      type="button"
      className={`inline-flex shrink-0 items-center justify-center gap-1.5 rounded-md font-medium whitespace-nowrap transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50 [&_svg]:size-4 [&_svg]:shrink-0 ${BUTTON_VARIANTS[variant]} ${BUTTON_SIZES[size]} ${className}`}
      {...props}
    />
  );
}

/** Styled native select that follows the popup's light/dark theme cleanly */
export function Select({
  className = "",
  children,
  ...props
}: SelectHTMLAttributes<HTMLSelectElement>) {
  return (
    <div className="relative w-full">
      <select
        className={`h-8 w-full appearance-none rounded-md border border-input bg-background ps-2.5 pe-8 text-[13px] text-foreground [color-scheme:light_dark] outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50 ${className}`}
        {...props}
      >
        {children}
      </select>
      <ChevronDownIcon
        className="pointer-events-none absolute end-2.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground"
        aria-hidden
      />
    </div>
  );
}

async function writeToClipboard(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const area = document.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "");
    area.style.position = "fixed";
    area.style.opacity = "0";
    document.body.appendChild(area);
    area.select();
    try {
      return document.execCommand("copy");
    } catch {
      return false;
    } finally {
      area.remove();
    }
  }
}

/** One-click copy button with transient copied confirmation */
export function CopyButton({
  value,
  label,
  copiedLabel = "Copied",
  variant = "ghost",
  size = "sm",
  className = "",
  onClick,
  ...props
}: Omit<ButtonHTMLAttributes<HTMLButtonElement>, "value"> & {
  value: string;
  label?: string;
  copiedLabel?: string;
  variant?: keyof typeof BUTTON_VARIANTS;
  size?: keyof typeof BUTTON_SIZES;
}) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
      }
    };
  }, []);

  const handleCopy = async (event: React.MouseEvent<HTMLButtonElement>) => {
    onClick?.(event);
    if (event.defaultPrevented) {
      return;
    }
    const ok = await writeToClipboard(value);
    if (!ok) {
      return;
    }
    setCopied(true);
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
    }
    timerRef.current = setTimeout(() => {
      setCopied(false);
      timerRef.current = null;
    }, 1800);
  };

  return (
    <Button
      variant={variant}
      size={size}
      className={className}
      aria-label={props["aria-label"] ?? (copied ? copiedLabel : "Copy")}
      onClick={handleCopy}
      {...props}
    >
      {copied ? (
        <CheckIcon className="text-success" aria-hidden />
      ) : (
        <CopyIcon aria-hidden />
      )}
      {copied ? copiedLabel : label}
    </Button>
  );
}

/** A notice with an icon, a title and a description; `destructive` for what the user has to fix */
export function Alert({
  variant = "default",
  title,
  children,
}: {
  variant?: "default" | "destructive";
  title?: ReactNode;
  children: ReactNode;
}) {
  const destructive = variant === "destructive";
  return (
    <div
      role="alert"
      className={`flex gap-2.5 rounded-lg border px-3 py-2.5 ${destructive ? "border-destructive/40 text-destructive" : ""}`}
    >
      <CircleAlertIcon className="mt-0.5 size-4 shrink-0" aria-hidden />
      <div className="min-w-0 space-y-1">
        {title && <p className="font-medium">{title}</p>}
        <div
          className={destructive ? "text-destructive" : "text-muted-foreground"}
        >
          {children}
        </div>
      </div>
    </div>
  );
}

/** An action's error */
export function ErrorAlert({ children }: { children: ReactNode }) {
  return <Alert variant="destructive">{children}</Alert>;
}

/** Opens a page in a new tab, which closes the popup */
export function openPage(url: string) {
  void browser.tabs.create({ url });
}
