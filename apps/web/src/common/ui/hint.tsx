import { createContext, useContext, type ReactElement, type ReactNode } from "react";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "./tooltip.tsx";

/** Whether a surrounding `HintGroup` already owns the tooltip delay. */
const HintGroupContext = createContext(false);

/**
 * Hints that belong together, such as the actions under one message. Base UI's shared delay makes
 * the next hint open instantly while a neighbour is showing, instead of restarting the cold delay
 * on every button the pointer crosses.
 */
export function HintGroup({ children }: { children: ReactNode }) {
  return (
    <HintGroupContext.Provider value={true}>
      <TooltipProvider>{children}</TooltipProvider>
    </HintGroupContext.Provider>
  );
}

/** Optional row hints must not intercept a click intended for the terminal or its opener. */
export function Hint({
  content,
  children,
  side = "top",
  offset = 4,
}: {
  content: ReactNode;
  children: ReactElement;
  side?: "top" | "right" | "bottom" | "left";
  /** Extra air between the trigger and the popup; a shorter trigger asks for more. */
  offset?: number;
}) {
  // The trigger stays inside the same provider in every state: a row that starts or stops
  // clipping must not be remounted, or the focused row would lose focus and its ring.
  const grouped = useContext(HintGroupContext);
  const tooltip = (
    <Tooltip disableHoverablePopup>
      <TooltipTrigger render={children} />
      {content !== undefined && content !== null && content !== "" && (
        <TooltipContent side={side} sideOffset={offset}>
          {content}
        </TooltipContent>
      )}
    </Tooltip>
  );
  return grouped ? tooltip : <TooltipProvider>{tooltip}</TooltipProvider>;
}
