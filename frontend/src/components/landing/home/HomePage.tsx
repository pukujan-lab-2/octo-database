import { Fragment, useEffect, useRef, useState, type CSSProperties } from "react";
import { Link } from "react-router-dom";
import { SignInCard } from "@/components/portal/SignInCard";
import type { Health } from "@/lib/types";
import {
  EVENTS_POSTER,
  FEATURES,
  HERO_IMAGE,
  HERO_LINES,
  LICENSE_URL,
  PAST_EVENTS,
  PROJECTS,
  PROJECTS_HEADLINE,
  REPO_URL,
  STATEMENT,
  UPCOMING_EVENTS,
} from "./content";
import "./home.css";

type HomePageProps = {
  health: Health | undefined;
  healthPending: boolean;
  notice: string | null;
  signingIn: boolean;
  onGuest: (input: { displayName?: string; turnstileToken?: string }) => Promise<boolean>;
};

const REDUCE_QUERY = "(prefers-reduced-motion: reduce)";

function usePrefersReducedMotion(): boolean {
  const [reduce, setReduce] = useState(
    () => typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia(REDUCE_QUERY).matches,
  );
  useEffect(() => {
    if (typeof window.matchMedia !== "function") return;
    const query = window.matchMedia(REDUCE_QUERY);
    const onChange = () => setReduce(query.matches);
    query.addEventListener("change", onChange);
    return () => query.removeEventListener("change", onChange);
  }, []);
  return reduce;
}

function bg(url: string): CSSProperties {
  return { backgroundImage: `url("${url}")` };
}

/** Hero headline: each line rises in word by word, then blurs out, 3.4s per line. */
function RotatingHeadline({ lines, reduce }: { lines: string[]; reduce: boolean }) {
  const [current, setCurrent] = useState<number | null>(0);
  const [leaving, setLeaving] = useState<number | null>(null);

  useEffect(() => {
    if (reduce) return;
    let index = 0;
    const timers: number[] = [];
    const id = window.setInterval(() => {
      const previous = index;
      index = (index + 1) % lines.length;
      setLeaving(previous);
      setCurrent(null);
      timers.push(window.setTimeout(() => setLeaving(null), 700));
      timers.push(window.setTimeout(() => setCurrent(index), 350));
    }, 3400);
    return () => {
      window.clearInterval(id);
      timers.forEach((timer) => window.clearTimeout(timer));
    };
  }, [lines, reduce]);

  return (
    <div className="rot" aria-hidden="true">
      {lines.map((line, k) => {
        const classes = ["line", current === k ? "on" : "", leaving === k ? "out" : ""].filter(Boolean).join(" ");
        const words = line.split(" ");
        return (
          <div key={line} className={classes}>
            {words.map((word, j) => (
              <Fragment key={j}>
                <span className="w" style={{ transitionDelay: `${j * 70}ms` }}>
                  {word}
                </span>
                {j < words.length - 1 ? " " : null}
              </Fragment>
            ))}
          </div>
        );
      })}
    </div>
  );
}

/** Feature cover flow: cards turn in 3D as they leave the centre. Starts centred. */
function CoverFlow({ reduce }: { reduce: boolean }) {
  const trackRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const track = trackRef.current;
    if (!track) return;

    const update = () => {
      const mid = track.getBoundingClientRect().left + track.clientWidth / 2;
      track.querySelectorAll<HTMLElement>(".slot").forEach((slot) => {
        const card = slot.querySelector<HTMLElement>(".card");
        if (!card) return;
        if (reduce) {
          card.style.transform = "";
          card.style.opacity = "";
          slot.style.zIndex = "";
          return;
        }
        const box = slot.getBoundingClientRect();
        const d = (box.left + box.width / 2 - mid) / box.width;
        const ad = Math.min(Math.abs(d), 2.4);
        card.style.transform = `translateX(${-d * 50}px) rotateY(${-d * 36}deg) scale(${1 - ad * 0.12})`;
        card.style.opacity = String(1 - Math.max(0, ad - 1.2) * 0.7);
        slot.style.zIndex = String(10 - Math.round(ad * 3));
      });
    };

    track.addEventListener("scroll", update, { passive: true });
    window.addEventListener("resize", update);
    track.scrollLeft = (track.scrollWidth - track.clientWidth) / 2;
    update();
    return () => {
      track.removeEventListener("scroll", update);
      window.removeEventListener("resize", update);
    };
  }, [reduce]);

  return (
    <div className="flow">
      <div className="track" ref={trackRef}>
        {FEATURES.map((feature) => (
          <div className="slot" key={feature.title}>
            <Link to={feature.href} className="card" style={bg(feature.image)}>
              <h3>{feature.title}</h3>
              <p>{feature.line}</p>
            </Link>
            <span className="mono">{feature.builtOn}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

export function HomePage({ health, healthPending, notice, signingIn, onGuest }: HomePageProps) {
  const reduce = usePrefersReducedMotion();

  return (
    <>
      <section className="cover">
        <div className="bg" style={bg(HERO_IMAGE)} />
        <nav className="nav" aria-label="Main">
          <Link to="/" className="mark">
            OCTO
          </Link>
          <div className="navpill">
            <a href="#features">Features</a>
            <a href="#projects">Built on Octo</a>
            <a href="#events">Events</a>
            <Link to="/docs">Docs</Link>
          </div>
          <a className="pill bone" href="#sign-in">
            Try Octo
          </a>
        </nav>
        <div className="copy">
          <p className="kick">
            Skip the <b>BORING PART</b>
          </p>
          <h1 className="sr-only">{HERO_LINES[0]}</h1>
          <RotatingHeadline lines={HERO_LINES} reduce={reduce} />
          <div className="cta">
            <a className="pill bone" href="#sign-in">
              Try Octo
            </a>
            <Link className="pill line" to="/docs">
              Read the docs
            </Link>
          </div>
        </div>
      </section>

      <section id="features" className="sec">
        <div className="wrap">
          <div className="head">
            <p className="split">
              Inside every <b>ROOM</b>
            </p>
          </div>
        </div>
        <CoverFlow reduce={reduce} />
      </section>

      <section className="sec statement">
        <div className="wrap">
          <p>{STATEMENT}</p>
          <div className="cta">
            <Link className="pill line" to="/docs">
              Read the docs
            </Link>
          </div>
        </div>
      </section>

      <section id="projects" className="sec light">
        <div className="wrap">
          <div className="head">
            <p className="split">
              Built on <b>OCTO</b>
            </p>
            <p className="mono head-note">
              {PROJECTS_HEADLINE}
            </p>
          </div>
          <div className="story-grid">
            {PROJECTS.map((project) => (
              <a key={project.name} className="story" href={project.href} target="_blank" rel="noreferrer">
                <div className="img" style={bg(project.image)}>
                  <span className="tag w">{project.tag}</span>
                </div>
                <span className="mono">{project.name}</span>
                <h4>{project.line}</h4>
                <p>{project.story}</p>
              </a>
            ))}
          </div>
        </div>
      </section>

      <section id="events" className="sec">
        <div className="wrap">
          <div className="head">
            <p className="split">
              Where it <b>SHIPPED</b>
            </p>
          </div>
          <div className="events-list">
            {PAST_EVENTS.map((event) => (
              <a key={event.name} className="event" href={event.href} target="_blank" rel="noreferrer">
                <span className="tag bone">{event.result}</span>
                <span className="name">{event.name}</span>
                <span className="mono">{event.project}</span>
              </a>
            ))}
          </div>

          <div className="sub-head">
            <p className="split">
              Coming <b>UP</b>
            </p>
          </div>
          <div className="up-band" style={bg(EVENTS_POSTER)}>
            <div className="up-grid">
              {UPCOMING_EVENTS.map((event) => (
                <article key={event.name} className="up-card">
                  <div className="up-text">
                    <p className="mono">{event.when}</p>
                    <h3>{event.name}</h3>
                    <p className="mono">{event.where}</p>
                  </div>
                  <a className="pill bone" href={event.href} target="_blank" rel="noreferrer">
                    RSVP
                  </a>
                </article>
              ))}
            </div>
          </div>
        </div>
      </section>

      <section className="sec bone">
        <div className="wrap">
          <p className="band-title">
            Open source. <b>HOST IT YOURSELF.</b>
          </p>
          <div className="cta band-cta">
            <a className="pill ink" href={REPO_URL} target="_blank" rel="noreferrer">
              GitHub
            </a>
            <a className="pill outline-ink" href={LICENSE_URL} target="_blank" rel="noreferrer">
              Apache 2.0
            </a>
          </div>
        </div>
      </section>

      <section id="sign-in" className="sec">
        <div className="wrap">
          <div className="head">
            <p className="split">
              Get <b>STARTED</b>
            </p>
          </div>
          <div className="dark signin">
            <SignInCard
              health={health}
              healthPending={healthPending}
              notice={notice}
              signingIn={signingIn}
              onGuest={onGuest}
              isDark={true}
            />
          </div>
        </div>
      </section>

      <footer className="foot">
        <div className="wrap">
          <div className="foot-row">
            <Link to="/" className="mark">
              OCTO
            </Link>
            <nav className="foot-links" aria-label="Footer">
              <Link to="/docs">Docs</Link>
              <Link to="/how-it-works">How it works</Link>
              <a href={REPO_URL} target="_blank" rel="noreferrer">
                GitHub
              </a>
            </nav>
          </div>
          <div className="arch" />
          <p className="mono status">
            API {health?.status ?? "unknown"} · v{health?.version ?? "—"}
          </p>
        </div>
      </footer>
    </>
  );
}
