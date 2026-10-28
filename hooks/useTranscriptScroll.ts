"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import {
  CHAT_SCROLL_REATTACH_TOLERANCE,
  CHAT_SCROLL_TAIL_TOLERANCE,
  getLiveFollowAttached,
  getFinalAnswerTop,
  getLiveFollowTop,
  isScrollAtTail,
  shouldShowScrollToLatest,
} from "@/lib/chat-lazy-load";
import { isStayAtReplyStartEnabled } from "@/lib/stay-at-reply-start-preference";

// The chat transcript's scroll: the initial jump to the newest message, the live follow of a
// streaming reply while the reader is at the tail, the sent prompt anchored at the top while
// its reply streams, and the "scroll to latest" button. The session hook tells it when a prompt
// was sent (`anchorPrompt`) and when streamed output arrived (`followLiveOutput`); the rest it
// reads from the transcript's own scroll container.

export interface UseTranscriptScrollOptions {
  /** How many messages the transcript holds: a change scrolls (to the prompt, or the tail). */
  messageCount: number;
  /** The session is loading: the scroll container is not rendered yet. */
  loading: boolean;
  agentRunning: boolean;
  /**
   * Whether a run is under way, as the session hook keeps it: set as a prompt is sent, ahead
   * of the render `agentRunning` arrives with.
   */
  agentRunningRef: RefObject<boolean>;
  /** A saved scroll position will be restored: skip the first jump to the newest message. */
  deferInitialScroll: boolean;
}

export interface TranscriptScroll {
  scrollContainerRef: RefObject<HTMLDivElement | null>;
  /** The last user message's row, which a sent prompt is scrolled to the top of the view. */
  lastUserMsgRef: RefObject<HTMLDivElement | null>;
  showScrollToBottom: boolean;
  /** The sent prompt is held at the top of the view while its reply streams below it. */
  promptAnchorActive: boolean;
  scrollToBottom: (behavior?: ScrollBehavior) => void;
  /** The "scroll to latest" button: back to the tail, following what streams there from now on. */
  scrollToLatest: () => void;
  scrollToMessage: (element: HTMLElement, viewportOffset?: number) => void;
  scrollUserMsgToTop: () => void;
  /** A prompt was sent: scroll its message to the top once it renders, and hold it there. */
  anchorPrompt: () => void;
  /** Streamed output arrived: follow it if the reader is at the tail. */
  followLiveOutput: () => void;
}

export function useTranscriptScroll({
  messageCount,
  loading,
  agentRunning,
  agentRunningRef,
  deferInitialScroll,
}: UseTranscriptScrollOptions): TranscriptScroll {
  const [promptAnchorActive, setPromptAnchorActive] = useState(false);
  const [showScrollToBottom, setShowScrollToBottom] = useState(false);
  const initialScrollDoneRef = useRef(deferInitialScroll);
  const lastUserMsgRef = useRef<HTMLDivElement | null>(null);
  const pendingScrollToUserRef = useRef(false);
  const isNearBottomRef = useRef(true);
  // Fork: true while live-follow holds the view at the top of a long part, not at the tail.
  const liveFollowHeldRef = useRef(false);
  const previousScrollTopRef = useRef(0);
  const liveFollowFrameRef = useRef<number | null>(null);
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);

  const cancelLiveFollow = useCallback(() => {
    if (liveFollowFrameRef.current !== null) {
      cancelAnimationFrame(liveFollowFrameRef.current);
      liveFollowFrameRef.current = null;
    }
  }, []);

  const scrollToBottom = useCallback((behavior: ScrollBehavior = "smooth") => {
    const container = scrollContainerRef.current;
    if (!container) return;
    // Scroll the chat container itself instead of scrolling a sentinel element
    // into view: that propagates to every scrollable ancestor, and on mobile
    // the keyboard-shifted document layer visibly jumps the whole app while
    // streaming content follows the tail.
    container.scrollTo({ top: container.scrollHeight, behavior });
    previousScrollTopRef.current = container.scrollTop;
    liveFollowHeldRef.current = false;
  }, []);

  // Fork: live-follow the tail while the streaming part fits the screen, then its top.
  const scrollLiveTail = useCallback(() => {
    const container = scrollContainerRef.current;
    if (!container) return;
    if (!isStayAtReplyStartEnabled()) {
      scrollToBottom("auto");
      return;
    }
    const blocks = container.querySelectorAll("[data-message-blocks]");
    const part = blocks[blocks.length - 1]?.lastElementChild;
    if (!part) {
      scrollToBottom("auto");
      return;
    }
    const partTop = part.getBoundingClientRect().top
      - container.getBoundingClientRect().top
      + container.scrollTop;
    const top = getLiveFollowTop(
      container.scrollTop, container.clientHeight, container.scrollHeight, partTop,
    );
    liveFollowHeldRef.current = top < container.scrollHeight - container.clientHeight - CHAT_SCROLL_TAIL_TOLERANCE;
    if (top === container.scrollTop) return;
    container.scrollTo({ top, behavior: "auto" });
    previousScrollTopRef.current = container.scrollTop;
  }, [scrollToBottom]);

  // Fork: the run ended and its steps folded into one row: put the final answer's top
  // at the top of the view instead of letting the browser clamp to the bottom.
  const scrollFinalAnswerToStart = useCallback(() => {
    const container = scrollContainerRef.current;
    if (!container) return;
    const answers = container.querySelectorAll("[data-message-role=\"assistant\"]");
    const answer = answers[answers.length - 1];
    if (!answer) {
      scrollToBottom("auto");
      return;
    }
    const answerTop = answer.getBoundingClientRect().top
      - container.getBoundingClientRect().top
      + container.scrollTop;
    const top = getFinalAnswerTop(answerTop, container.clientHeight, container.scrollHeight);
    container.scrollTo({ top, behavior: "auto" });
    previousScrollTopRef.current = container.scrollTop;
    liveFollowHeldRef.current = top < container.scrollHeight - container.clientHeight - CHAT_SCROLL_TAIL_TOLERANCE;
  }, [scrollToBottom]);

  const scrollToLatest = useCallback(() => {
    // The reader asked for the tail, so the live follow attaches now, as if they had scrolled
    // there. Left to the scroll events, it would not: a smooth scroll ends where the bottom was
    // when it started, and a reply that grew meanwhile leaves it short of the reattach
    // tolerance. Attached, the scroll down keeps it so, and the next output reaches the bottom.
    isNearBottomRef.current = true;
    scrollToBottom("smooth");
  }, [scrollToBottom]);

  const followLiveOutput = useCallback(() => {
    // Live-follow the streaming output only when the user is already near
    // the bottom of the message list. If they scrolled up, leave them there.
    if (!pendingScrollToUserRef.current && isNearBottomRef.current && liveFollowFrameRef.current === null) {
      // Defer the scroll so React has time to update the DOM with the new
      // streaming content; otherwise the scroll may target stale layout.
      liveFollowFrameRef.current = requestAnimationFrame(() => {
        liveFollowFrameRef.current = null;
        if (isNearBottomRef.current) scrollLiveTail();
      });
    }
  }, [scrollLiveTail]);

  const anchorPrompt = useCallback(() => {
    pendingScrollToUserRef.current = true;
    setPromptAnchorActive(true);
  }, []);

  const scrollToMessage = useCallback((element: HTMLElement, viewportOffset = 16) => {
    const container = scrollContainerRef.current;
    if (!container) return;
    cancelLiveFollow();
    initialScrollDoneRef.current = true;
    pendingScrollToUserRef.current = false;
    isNearBottomRef.current = false;
    setPromptAnchorActive(false);
    container.scrollTo({
      top: element.getBoundingClientRect().top
        - container.getBoundingClientRect().top
        + container.scrollTop
        - viewportOffset,
      behavior: "instant",
    });
    previousScrollTopRef.current = container.scrollTop;
  }, [cancelLiveFollow]);

  const scrollUserMsgToTop = useCallback(() => {
    const container = scrollContainerRef.current;
    const el = lastUserMsgRef.current;
    if (!container || !el) return;
    const elAbsTop = el.getBoundingClientRect().top - container.getBoundingClientRect().top + container.scrollTop;
    const maxScrollTop = Math.max(0, container.scrollHeight - container.clientHeight);
    const targetTop = Math.min(Math.max(0, elAbsTop - 16), maxScrollTop);

    cancelLiveFollow();
    isNearBottomRef.current = true;
    liveFollowHeldRef.current = false;
    previousScrollTopRef.current = targetTop;
    container.scrollTo({ top: targetTop, behavior: "auto" });
  }, [cancelLiveFollow]);

  const handleScrollPositionChange = useCallback(() => {
    const container = scrollContainerRef.current;
    if (container) {
      const { scrollTop, clientHeight, scrollHeight } = container;
      const previousTop = previousScrollTopRef.current;
      const isAgentRunning = agentRunningRef.current;
      const wasAttached = isNearBottomRef.current;
      const isAttached = getLiveFollowAttached(
        wasAttached,
        previousScrollTopRef.current,
        scrollTop,
        clientHeight,
        scrollHeight,
        isAgentRunning
          ? CHAT_SCROLL_REATTACH_TOLERANCE
          : CHAT_SCROLL_TAIL_TOLERANCE,
      );
      isNearBottomRef.current = isAttached;
      previousScrollTopRef.current = scrollTop;
      // Fork: only the reader scrolling down to the tail ends the hold: a clamp by the
      // browser, after the content got shorter, moves the view up.
      if (scrollTop > previousTop && isScrollAtTail(scrollTop, clientHeight, scrollHeight)) liveFollowHeldRef.current = false;
      const shouldShow = shouldShowScrollToLatest(scrollTop, clientHeight, scrollHeight);
      setShowScrollToBottom((previous) => (previous === shouldShow ? previous : shouldShow));
      if (!wasAttached && isAttached && isAgentRunning) {
        scrollLiveTail();
      } else if (!isAttached) {
        cancelLiveFollow();
      }
    }
  }, [agentRunningRef, cancelLiveFollow, scrollLiveTail]);

  useEffect(() => {
    const container = scrollContainerRef.current;
    if (!container) return;
    previousScrollTopRef.current = container.scrollTop;
    container.addEventListener("scroll", handleScrollPositionChange, { passive: true });
    return () => {
      container.removeEventListener("scroll", handleScrollPositionChange);
    };
  }, [messageCount, loading, handleScrollPositionChange]);

  useEffect(() => {
    if (!agentRunning) setPromptAnchorActive(false);
  }, [agentRunning]);

  useLayoutEffect(() => {
    if (messageCount > 0) {
      if (pendingScrollToUserRef.current) {
        pendingScrollToUserRef.current = false;
        initialScrollDoneRef.current = true;
        scrollUserMsgToTop();
      } else if (!initialScrollDoneRef.current) {
        initialScrollDoneRef.current = true;
        scrollToBottom("instant");
      } else if (!agentRunningRef.current && isNearBottomRef.current) {
        if (liveFollowHeldRef.current) scrollFinalAnswerToStart();
        else scrollToBottom("auto");
      }
    }
  }, [messageCount, agentRunning, agentRunningRef, scrollToBottom, scrollFinalAnswerToStart, scrollUserMsgToTop]);

  // A follow still waiting for its frame when the chat closes.
  useEffect(() => cancelLiveFollow, [cancelLiveFollow]);

  return {
    scrollContainerRef,
    lastUserMsgRef,
    showScrollToBottom,
    promptAnchorActive,
    scrollToBottom,
    scrollToLatest,
    scrollToMessage,
    scrollUserMsgToTop,
    anchorPrompt,
    followLiveOutput,
  };
}
