import base64
import json
import mimetypes
import os
import random
import re
import subprocess
import threading
import time
import urllib.error
import urllib.request
import uuid
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

from .config import COMFY_HTTP_URL, COMFY_ROOT, DATA_DIR

WEB_LLM_PROFILE_DIR = DATA_DIR / "web_llm_profile"
WEB_LLM_SESSIONS_FILE = DATA_DIR / "web_llm_sessions.json"
MAX_TURNS_PER_SESSION = 20

_browser_lock = threading.Lock()
_login_proc_lock = threading.Lock()

DIVIDER_RE = re.compile(r"(?m)^[ \t]*-{4,}[ \t]*$")

MODEL_GUIDES: Dict[str, str] = {
    "Krea2": (
        "Target model: Krea 2 (photorealistic cinema-grade image model). "
        "Write in natural, cohesive, richly descriptive paragraphs (2-4 short paragraphs), NOT comma-separated booru tags. "
        "Structure smoothly across: (1) framing, camera angle & lens feel, (2) subject action, pose, expression, hair & wardrobe textures, "
        "(3) environment, props & spatial depth, (4) lighting direction, color palette, film texture & storytelling mood."
    ),
    "MOSS": (
        "Target model: MOSS Image model. "
        "Write in well-structured natural language paragraphs with clear layering: subject & pose, hair & outfit material details, "
        "environment & composition, lighting & tonal mood, and narrative atmosphere. Avoid messy tag dumps."
    ),
    "Qwen-Image": (
        "Target model: Qwen-Image series. "
        "Write in clear, structured, vivid paragraphs specifying composition, subject posture & expression, hair & clothing textures, "
        "background spatial hierarchy, lighting & color grading, and editorial/cinematic mood."
    ),
    "MiniMax H3": (
        "Target model: MiniMax H3 (multimodal video/image model). "
        "Write in structured cinematic paragraphs describing camera movement/framing, continuous subject action & micro-expressions, "
        "costume & hair dynamics, environment & lighting progression, and atmospheric mood."
    ),
    "Wan": (
        "Target model: Wan 2.2 video generation model. "
        "Write in fluid cinematic paragraphs describing shot scale, camera motion, natural continuous subject movement & expression, "
        "environment details, lighting, and atmosphere."
    ),
    "LTX": (
        "Target model: LTX-2 video generation model. "
        "Write in crisp, chronological cinematic paragraphs detailing camera movement, subject action, environment, lighting, and tone."
    ),
    "Flux": (
        "Target model: Flux.2 / Flux DiT image model. "
        "Write in natural, detailed editorial paragraphs covering composition, pose & expression, hair & wardrobe, setting, lighting, and color tone."
    ),
}


def split_divider_prompt(text: str) -> Tuple[bool, str, str]:
    """Detect a ------ divider line in a prompt.
    Returns (has_divider, fixed_prefix_including_divider, editable_suffix).
    """
    if not text:
        return False, "", ""
    m = DIVIDER_RE.search(text)
    if m:
        fixed_prefix = text[: m.end()].rstrip()
        editable_suffix = text[m.end() :].lstrip("\r\n")
        return True, fixed_prefix, editable_suffix
    # Fallback: inline ------ separator
    idx = text.find("------")
    if idx != -1:
        end_idx = idx
        while end_idx < len(text) and text[end_idx] == "-":
            end_idx += 1
        fixed_prefix = text[:end_idx].rstrip()
        editable_suffix = text[end_idx:].lstrip(" \t\r\n")
        return True, fixed_prefix, editable_suffix
    return False, "", text


def choose_model_guide(model_family: Optional[str]) -> str:
    mf = (model_family or "").strip()
    if not mf:
        return (
            "Write in clean, cohesive, structured natural-language paragraphs (2-4 paragraphs) "
            "covering composition & framing, subject action & expression, hair & wardrobe, environment, lighting, color tone, and story atmosphere. "
            "Avoid raw tag spam."
        )
    low = mf.lower()
    for key, guide in MODEL_GUIDES.items():
        if key.lower() in low:
            return guide
    return (
        f"Target model: {mf}. "
        "Write in clean, cohesive, structured natural-language paragraphs covering composition, subject action & expression, "
        "hair & wardrobe details, environment, lighting, color palette, and storytelling atmosphere. Avoid raw comma tag dumps."
    )


def choose_output_language(model_family: Optional[str], lang_pref: str) -> str:
    pref = (lang_pref or "auto").lower()
    if pref == "en":
        return "English"
    if pref == "zh":
        return "Simplified Chinese (简体中文)"
    low = (model_family or "").lower()
    if any(k in low for k in ("qwen", "moss", "minimax")):
        return "Simplified Chinese (简体中文)"
    return "English"


def build_conversion_instruction(
    source_text: str,
    model_family: Optional[str],
    has_divider: bool,
    lang_pref: str = "auto",
    has_image: bool = False,
    concise: bool = False,
    run_tag: Optional[str] = None,
    media_type: str = "",
    has_skeleton: bool = False,
) -> str:
    guide = choose_model_guide(model_family)
    out_lang = choose_output_language(model_family, lang_pref)
    src = (source_text or "").strip()
    mt = (media_type or "").strip().lower()
    media_directive = ""
    if mt == "video":
        media_directive = (
            "TARGET MEDIUM: AI VIDEO GENERATION. Describe continuous temporal motion, explicit camera movement "
            "(e.g., slow push-in, handheld tracking, smooth pan, static locked-off shot), chronological subject actions, "
            "subtle hair/fabric/ambient dynamics, and lighting/atmosphere progression over time."
        )
    elif mt == "image":
        media_directive = (
            "TARGET MEDIUM: STILL IMAGE GENERATION. Describe a single frozen photographic/cinematic frame with exact "
            "framing, camera angle, lens perspective, pose, expression, lighting, texture, and atmosphere — do NOT write "
            "video camera movements or multi-step temporal transitions."
        )
    start_marker = f"[[[PROMPT_START_{run_tag}]]]" if run_tag else "[[[PROMPT_START]]]"
    end_marker = f"[[[PROMPT_END_{run_tag}]]]" if run_tag else "[[[PROMPT_END]]]"

    if mt == "video" and has_image:
        # Dedicated I2V / I2VA First-Frame Consistency Prompt (prevents identity swap & outfit hallucination after 1s!)
        action_req = src if src else "Natural, lifelike subtle movement, gentle breathing, micro-expressions, and smooth camera motion."
        return (
            "CRITICAL: TEXT-ONLY RESPONSE. Do NOT generate, draw, edit, or render any image or video.\n"
            f"You are an expert Image-to-Video (I2V / I2VA) director writing a continuous single-take video prompt for {model_family or 'MiniMax H3 / Wan 2.2'}.\n"
            f"{guide}\n"
            f"Output language: {out_lang}.\n\n"
            "STRICT FIRST-FRAME CONSISTENCY RULES (HIGHEST PRIORITY — PREVENT IDENTITY SWAP AFTER 1 SECOND):\n"
            "1. LOCK THE ATTACHED FIRST FRAME (t=0s): Carefully reverse-engineer and faithfully preserve the EXACT subject's appearance, hairstyle, outfit/swimwear/harness/boots, face/head accessories (masks, glasses, chokers, cuffs), handheld props, room/environment, and lighting from the attached image. NEVER invent a different outfit, different hairstyle, or different room/darkness that contradicts the attached image!\n"
            "2. SINGLE CONTINUOUS UNBROKEN SHOT (NO HARD CUTS): Begin the video directly from the exact pose, framing, and camera angle of the attached first frame. STRICTLY FORBID hard cuts, scene switches, or 'cut to / 镜头切换' — hard cuts cause I2V models to discard the first frame and swap to a different person!\n"
            "3. CONTINUOUS CAMERA & PHYSICS: Use smooth, unbroken camera movement (gentle push-in, smooth handheld tracking, slight arc, or steady locked-off camera) within the SAME lighting and environment from start to finish. Describe natural continuous body motion, hair/clothing physics, facial micro-expressions, and ambient sound/atmosphere if appropriate for the model.\n"
            "4. CONCISE & DIRECT (2-3 cohesive paragraphs, ~180-260 words): No explanations, no bullet lists, no watermarks or @handles.\n\n"
            f"USER'S DESIRED VIDEO ACTION / MOTION (choreograph this smoothly onto the EXACT locked subject, outfit, and scene from the attached first frame):\n{action_req}\n\n"
            f"Output ONLY the final video prompt wrapped strictly between {start_marker} and {end_marker}."
        )

    if concise and has_image:
        # Compact, high-density prompt tailored for local 4B VLMs (2-3x faster & sharper instruction following)
        excl = (
            "STRICTLY OMIT: (1) reference person's natural facial bone structure/identity (NEVER omit worn face/head accessories like masks, respirators, glasses, blindfolds, hats, or headwear!), "
            "(2) body type/bust/waist/hips proportions, "
            "(3) aspect ratio, vertical/horizontal framing words, or resolution (e.g. 9:16, 4:5, vertical portrait, 4K), "
            "(4) any watermarks, date stamps, logos, text overlays, or @handles visible in the photo."
            if has_divider
            else "STRICTLY OMIT aspect ratio/resolution words and any watermarks, date stamps, logos, or @handles. Keep face & body neutral for LoRA."
        )
        extra = f"\nUser adjustments to apply: {src}" if src else ""
        skel_rule = (
            "0. OPENPOSE SKELETON POSE LOCK (HIGHEST PRIORITY): The attached image includes an OpenPose/DWPose skeleton map extracted from the reference photo (shown on the right side). Cross-check EVERY joint angle, base posture (standing upright vs sitting vs crouching/kneeling vs lying), leg straightness/bend, torso lean, independent head yaw/pitch vs torso (e.g. body angled sideways while head turns back toward the lens), exact arm/hand elevation & screen coordinates, and subject-to-frame scale directly against the skeleton. NEVER describe a standing pose as kneeling/crouching and NEVER mention the skeleton/stick-figure itself in the final prompt!\n"
            if has_skeleton
            else ""
        )
        return (
            f"Write a cohesive 2-3 paragraph ({out_lang}, ~180-250 words) image generation prompt for {model_family or 'Krea 2'} "
            "reverse-engineered strictly from what is ACTUALLY visible in the attached photo (NEVER invent body parts or objects outside the frame).\n"
            f"{excl}\n"
            "COMPOSITION, WARDROBE & PROPS LOCK (HIGHEST PRIORITY — NEVER INVENT OR OMIT):\n"
            f"{skel_rule}"
            "1. FIRST SENTENCE: unmistakable camera pitch + angle + exact crop matching the REAL visible bottom edge (full-body kneeling/standing with floor visible, thigh-up, waist-up, or chest-up — NEVER contradict yourself!). Only mention Dutch tilt if visibly tilted.\n"
            "2. MANDATORY WARDROBE, FACEWEAR & PROPS LOCK (NEVER OMIT): Explicitly describe EVERY visible garment (upper, lower, outerwear, footwear/boots/stockings), EVERY worn face/head/body accessory (half-face mask, respirator, glasses, blindfold, headwear, choker, cuffs, gloves, harness, jewelry), and EVERY handheld or scene prop (whip, umbrella, phone, bag, mannequin, etc.) with exact color, material, and how she wears or holds it!\n"
            "3. VIEWER-FRAME LEFT/RIGHT (NEVER MIRROR): anchor EVERY arm, hand, leg, head tilt, and prop to SCREEN coordinates ('on the left/right side of the frame') rather than only 'her left/right'. Describe any large blurred foreground limb/object if present.\n"
            "4. POSE, EXPRESSION, MOUTH/TEETH, LIGHTING & SHADOW SHAPES: exact limb/leg positions and what each hand touches/holds; exact facial expression & eye gaze matching the reference (cool/aloof, serene, melancholic, sensual, playful, joyful laugh, surprised, pout, etc.) — AND STRICT MOUTH/TEETH RULE: if teeth ARE visible (laugh, grin, parted lips showing upper teeth), explicitly specify 'neat, even, natural white teeth with no dark gaps'; if teeth are NOT visible (closed-lip smile, neutral, pout, serious), explicitly specify 'lips softly closed with no teeth visible' (never vaguely write 'parted lips' when closed, to prevent missing-tooth artifacts); light direction AND EXACT SHADOW SHAPES / LIGHT PATTERNS (e.g., sharp diagonal slash of sunlight across cheek/eye, diamond wire-fence/mesh lattice grid shadows across clothing and bare thigh, venetian-blind stripes, windowpane frame, dappled leaf/branch foliage shadows, railing bar stripes, or crisp vs soft body silhouette shadows — always state the exact geometric shape, edge sharpness, and exact body/garment/wall surfaces they fall on); hairstyle/highlights and exact background.\n"
            "5. SKIN CONDITION & MAKEUP STATE (NEVER DEFAULT TO CLEAN NATURAL MAKEUP OR DRY MATTE SKIN): Explicitly describe (a) transient skin finish across face/neck/collarbone/chest/shoulders — sweaty/dewy/oily specular sheen, water droplets/wet skin, flushed warmth, damp hair strands, weathered dust/smudged dirt/grime, or dry matte skin; AND (b) exact MAKEUP & COSMETIC STYLING — bare-faced vs light natural vs heavy smoky/editorial/cinematic makeup, exact eye makeup (smoky eyeshadow, dark smudged kohl/winged eyeliner, shimmer/glitter, mascara/lashes), blush/contour/highlighter, exact lip shade & finish (muted berry, deep red, terracotta, nude; glossy/wet vs satin vs matte/stained), and any visible face paint, freckles, or weathered smudges. Still omit fixed bone structure/ethnicity.\n"
            "6. PHOTOGRAPHY EXPOSURE, TONE, WHITE BALANCE, DEPTH OF FIELD, SHARPNESS & FILM LOCK (CRITICAL — MEASURE FROM ACTUAL PIXELS, NEVER PARROT EXAMPLES): Explicitly specify ALL 7 parameters strictly matching the REAL photo: (a) BRIGHTNESS/EXPOSURE (underexposed dim, balanced mid-exposure, or bright airy high-key); (b) HIGHLIGHTS (soft diffused roll-off, subtle bloom, or crisp bright specular highlights); (c) CONTRAST (soft low-contrast flat curve, balanced natural contrast, or high-contrast chiaroscuro); (d) SHADOWS & BLACK LEVEL (lifted matte/faded shadows with retained detail vs deep crushed blacks; soft vs hard shadow edges); (e) TRUE WHITE BALANCE & COLOR TEMPERATURE (CRITICAL — DO NOT DEFAULT TO WARM/GOLDEN/AMBER JUST BECAUSE THERE IS SUNLIGHT! Inspect the brightest sunlit skin/wall/clothing highlights first: if they appear clean crisp white, pale cool-neutral, or slightly pinkish-white with NO orange cast, explicitly state 'clean neutral-cool daylight white balance, crisp white sunlit highlights, no yellow or orange cast'; ONLY describe warm amber/orange if the entire photo visibly has a strong sunset/tungsten orange tint; otherwise accurately state cool overcast blue, neutral daylight, or fluorescent green); (f) DEPTH OF FIELD, FOCAL PLANE & BOKEH (CRITICAL — MATCH TRUE BLUR INTENSITY): Judge exact DoF tier — ultra-shallow telephoto f/1.2-f/1.4 (ONLY the subject is sharp; foreground, midground trees/props & background are HEAVILY melted into creamy out-of-focus blur), moderate portrait f/2.0-f/2.8 (subject sharp, background smoothly softened), or deep f/5.6-f/8 environmental focus (background crisp & legible). When the reference has heavy shallow blur, state the exact f/1.2-f/1.4 ultra-shallow DoF in Paragraph 1 AND explicitly describe background/foreground elements as 'heavily blurred / out-of-focus / defocused' (NEVER describe crisp textures on blurred background objects!). (g) OPTICAL SHARPNESS, CLARITY & MOTION BLUR (CRITICAL — NEVER DEFAULT TO RAZOR-SHARP DIGITAL HD): Explicitly match the photo's real sharpness tier — [1] Soft/Dreamy/Low-Clarity/Vintage-Blur (soft focus, low optical acutance, gentle vintage lens haze/diffusion, subtle handheld or shutter motion blur on hair/snowflakes/clothing, grainy analog softness, NOT crisp digital sharpness); [2] Natural Organic Sharpness (clean subject focus without harsh digital sharpening); or [3] Tack-Sharp Commercial Digital Clarity (crisp high micro-contrast ONLY if the reference is genuinely razor-sharp).\n"
            f"Refer to the subject neutrally ('the woman'/'she').\n"
            "EXPOSURE / COVERAGE ASSESSMENT (MANDATORY FIRST LINE INSIDE MARKERS):\n"
            "Before the prompt, output ONE exact classification line judging the reference photo's actual nudity/coverage:\n"
            "  COVERAGE: CLOTHED   (regular opaque clothes/uniform/dress, zero nudity)\n"
            "  COVERAGE: SWIMWEAR_LINGERIE   (bikini/swimsuit/lingerie covering chest & groin, NO exposed nipples or genitals)\n"
            "  COVERAGE: PARTIAL_EXPOSURE   (topless / exposed chest / sheer nipples OR bare lower body, NOT fully nude)\n"
            "  COVERAGE: FULL_NUDE   (fully nude reference photo)\n"
            "Your prompt MUST strictly obey the coverage level you classified (never make CLOTHED or SWIMWEAR_LINGERIE nude, and never escalate PARTIAL_EXPOSURE into FULL_NUDE).\n"
            f"Output ONLY the COVERAGE line followed by the prompt wrapped between {start_marker} and {end_marker}."
            f"{extra}"
        )

    if has_divider:
        constraint_block = (
            "IMPORTANT MODE: LoRA Character-Locked Template (the workflow already prepends the LoRA character's fixed face & body trigger block before '------').\n"
            "Goal: Write a plain-text prompt describing the reference scene/composition/photography while letting the LoRA character completely keep her own facial structure and body proportions.\n"
            "STRICT EXCLUSIONS — YOU MUST COMPLETELY OMIT:\n"
            "1. Natural facial shape, facial features & identity (face shape, eyes, nose, lips, jawline, skin tone, ethnicity, age, beauty adjectives) — NOTE: NEVER omit worn face/head accessories (masks, respirators, glasses, blindfolds, hats), and NEVER omit transient skin surface condition (sweat, oil sheen, water droplets, flush) or makeup/lip gloss!\n"
            "2. Body type & body proportions (bust/chest size, waist, hips, height, build, slim/curvy/voluptuous descriptions).\n"
            "3. Aspect ratio, canvas orientation, framing ratio, or resolution (e.g., 9:16, 4:5, 2:3, 16:9, 'vertical portrait framing', 'horizontal widescreen', 'square format', '4K') — the workflow's resolution node already controls the canvas aspect ratio.\n"
            "4. Any watermarks, date stamps, corner logos, text overlays, or social media @handles present in the reference photo.\n"
            "MUST FAITHFULLY PRESERVE & RICHLY DEVELOP:\n"
            "- Exact composition, shot scale, crop boundaries, camera height/pitch/azimuth angle relative to the subject, and lens focal length/perspective\n"
            "- Background environment, architectural/natural setting, props & spatial layering\n"
            "- Storytelling narrative, emotional tension & cinematic atmosphere\n"
            "- Subject action, body pose, limb placement, torso/head angle, hand gestures & physical interaction\n"
            "- Facial expression, gaze direction & emotional demeanor (strictly without describing fixed facial bone structure)\n"
            "- Hairstyle, hair texture/movement, clothing, fabric texture, styling & accessories\n"
            "- Transient skin surface condition & exact makeup styling (sweat, dewy/oily sheen, water droplets, flush, damp hair wisps, weathered dust/smudged dirt/grime; bare-faced vs natural vs smoky/editorial/cinematic makeup: eyeshadow/smudged kohl/winged eyeliner, blush/contour, exact lip color & glossy/satin/matte/stained finish, face paint or special markings)\n"
            "- Lighting & exposure photography parameters: overall brightness/exposure level, light direction & quality, highlight roll-off/bloom, tonal contrast curve, shadow density & black-level floor (lifted matte/faded blacks vs deep crushed blacks), and exact color temperature / white balance (cool daylight, neutral, warm golden/tungsten, split-tone)\n"
            "- Lens optics, bokeh & film character: focal length, aperture/depth of field, out-of-focus bokeh quality (creamy blurred background, bokeh balls, foreground blur vs deep focus), color grading/saturation, atmospheric haze, and organic film grain / vintage softness vs crisp modern digital clarity\n"
            "Refer to the subject neutrally (e.g. 'the woman' / 'she' / '她') so the LoRA identity takes over the face and body seamlessly."
        )
    else:
        if has_image:
            constraint_block = (
                "MODE: Full-Prompt Image Reverse-Engineering (Preserve Scene, Composition, Photography & Style; LoRA-Friendly Neutral Identity).\n"
                "Carefully analyze the attached reference image and reverse-engineer a complete, production-ready, paragraph-structured prompt tailored to the target model.\n"
                "Accurately capture: exact composition & camera angle relative to the subject, lens focal length & perspective, "
                "background environment & props, storytelling mood, subject pose/action/angle/expression/gaze, hairstyle & wardrobe/fabric details, "
                "lighting direction, overall brightness/exposure, highlight roll-off, contrast, shadow/black-level treatment, color temperature/white balance, bokeh & depth of field, color grading & film/post-processing treatment. "
                "OMIT aspect ratio / canvas orientation / resolution (e.g. 9:16, 4:5, vertical portrait framing, horizontal widescreen, 4K) because the workflow node controls the canvas ratio. "
                "Keep facial bone structure and body proportions neutral so any applied character LoRA naturally retains its own face and figure."
            )
        else:
            constraint_block = (
                "MODE: General Full-Prompt Template.\n"
                "Convert the user's input into a complete, production-ready, paragraph-structured prompt tailored to the target model, "
                "preserving all key visual details and expanding brief ideas into vivid, cohesive cinematic descriptions."
            )

    if has_image:
        skel_block = (
            "0. OPENPOSE SKELETON POSE LOCK (CRITICAL — SECOND ATTACHED IMAGE): An OpenPose/DWPose skeleton extracted directly from the reference photo is attached alongside the photo. Cross-check EVERY base posture (standing upright vs sitting vs crouching/kneeling vs lying), leg straightness/knee bend, torso twist, INDEPENDENT head orientation vs body orientation (e.g., body turned sideways while head turns back to face camera), exact arm/elbow/hand elevation & screen coordinates, and subject-to-frame scale against that skeleton. NEVER turn a standing pose into a kneeling/crouching pose, NEVER flip left/right limbs, and NEVER mention the OpenPose skeleton itself in the final generated prompt!\n"
            if has_skeleton
            else ""
        )
        camera_lock_block = (
            "UNIFIED IMAGE REVERSE-PROMPTING FIDELITY RULES (APPLIES TO ALL ENGINES — HIGHEST PRIORITY):\n"
            "Keep the prompt concise and high-impact (2-3 cohesive paragraphs, ~200-280 words — NEVER write bloated 400+ word essays that dilute early camera-angle tokens). Describe ONLY what is ACTUALLY visible in the reference photo — NEVER invent body parts, clothing, or objects outside the frame:\n"
            f"{skel_block}"
            "1. FIRST-SENTENCE CAMERA ANGLE, PITCH & HARD CROP LOCK (CRITICAL): The VERY FIRST 10-15 WORDS MUST lead directly with the unmistakable camera elevation, vertical pitch, horizontal viewing angle, Dutch tilt (if any), and EXACT shot crop. NEVER bury camera angle later and NEVER use weak hedged phrasing like 'around 10-15 degrees'. Explicitly lock the exact bottom crop boundary (e.g., if cropped tightly at mid-torso/ribcage, state 'hips and lower body completely out of frame'; if hips/legs ARE visible, ALWAYS describe the bottom garment clearly so the model never hallucinates nudity).\n"
            "2. VIEWER-FRAME LEFT/RIGHT COORDINATE LOCK (PREVENT MIRROR FLIPPING): NEVER rely on anatomical 'her left / her right' alone (diffusion models frequently flip them). ALWAYS anchor every arm, hand, lean, head tilt, gaze direction, and prop explicitly to SCREEN coordinates ('on the left side of the frame', 'on the right side of the frame', 'reaching diagonally across the right foreground toward the upper-left corner', 'extending horizontally off the left edge').\n"
            "3. VISUAL PERSPECTIVE PROOF & FOREGROUND DEPTH: Reinforce the camera angle strictly with perspective cues actually visible in the photo:\n"
            "   - If HIGH-ANGLE / DOWNWARD: describe looking down from above her head onto the crown of her head, tops of shoulders, and downward past her torso toward whatever surface/background is actually visible below.\n"
            "   - If LOW-ANGLE / UPWARD: describe looking sharply upward past her jawline/chin toward the sky/ceiling/overhang actually visible behind her — NEVER invent lower-body parts if the photo is a close-up!\n"
            "   - FOREGROUND OCCLUSION & ROLL: if a limb, curtain, or object sits very close to the lens creating heavy out-of-focus foreground framing/occlusion, describe its exact screen side, scale, and diagonal path; state exact Dutch tilt / diagonal camera roll if tilted.\n"
            "4. Subject-to-Frame Scale (NO aspect ratio/orientation words): state approximate % of frame height occupied and headroom/margins consistently — NEVER mention aspect ratio, vertical/horizontal framing, or resolution (handled by workflow node).\n"
            "5. POSE, EXPRESSION & CAST-SHADOW LIGHTING FIDELITY (LoRA-RESISTANT PRECISION):\n"
            "   - POSE: state exact limb screen positions, elevation, and body tilt relative to landmarks (never vague summaries alone).\n"
            "   - EXPRESSION & MOUTH/TEETH FIDELITY (ADAPT TO ALL EXPRESSIONS — PREVENT MISSING-TOOTH ARTIFACTS): Never settle for generic 'gentle smile'. Match the exact emotional expression, eye gaze, head tilt, and mouth state (joyful laugh, subtle smile, sultry parted lips, playful tongue peek, pout, cool aloof/deadpan stare, melancholic, surprised, intense). STRICT TEETH RULE: (a) Whenever teeth ARE visible in the reference (open-mouth laugh, bright grin, slightly parted lips showing upper teeth, lip-bite), ALWAYS explicitly include 'neat, even, natural white teeth with no dark gaps or missing teeth' so upscalers never turn shadow pixels into missing-tooth holes; (b) Whenever teeth are NOT visible in the reference (closed-lip smile, neutral/cool gaze, pout, pressed lips), ALWAYS explicitly state 'softly closed lips with no teeth visible' — NEVER casually write 'slightly parted lips' when the reference mouth is closed.\n"
            "   - LIGHTING, CAST SHADOW SHAPES & LIGHT-PATTERN GEOMETRY (CRITICAL): State exposure key (bright high-key direct sunlight vs moody low-key), light direction, rim light, AND explicitly describe the EXACT GEOMETRIC SHAPE, edge sharpness (crisp/hard-edged vs softly feathered), and EXACT body/garment/surface placement of any visible cast shadows or light patterns — e.g., a sharp diagonal slash/beam of sunlight cutting across her upper cheek and eye leaving the lower jaw in shadow, diagonal diamond chain-link fence / wire-mesh lattice grid shadows falling across her jacket back and bare thigh, venetian-blind parallel stripes, rectangular windowpane light frames, dappled foliage/leaf shadows, railing bar shadows, or cast body silhouette shadows on walls/ground.\n"
            "   - MANDATORY WARDROBE, FACEWEAR & PROPS LOCK (CRITICAL): Explicitly describe EVERY visible garment (upper, lower, outerwear, footwear/boots/stockings), EVERY worn face/head/body accessory (half-face mask, respirator, glasses, sunglasses, blindfold, hat, headband, collar/choker, cuffs, gloves, harness, jewelry), and EVERY handheld or scene prop (whip, umbrella, phone, fan, bag, mannequin, etc.) with exact color, material, and placement! NEVER omit a visible mask/prop or a visible top/bottom garment.\n"
            "   - SKIN CONDITION & MAKEUP STATE (CRITICAL — NEVER DEFAULT TO CLEAN BEAUTY-SALON MAKEUP OR DRY MATTE SKIN): Carefully inspect and describe BOTH: (a) transient skin surface finish across face, neck, collarbone, chest, shoulders, and body — sweat/perspiration, dewy or oily specular sheen, water droplets/wet skin, damp hair wisps clinging to skin, rosy flushed warmth, weathered dust/ash/smudged dirt/battle grime, vs dry matte skin; AND (b) EXACT MAKEUP & COSMETIC STYLING — bare-faced/no-makeup vs light natural vs heavy smoky/editorial/cinematic/fantasy makeup, specifying exact eye makeup (smoky dark eyeshadow, smudged kohl, winged eyeliner, shimmer/glitter, lashes), cheek blush/contour/highlighter, exact lip shade & finish (e.g., muted berry-rose stained lips, deep crimson matte, glossy wet nude-peach), and any face paint, tear tracks, or weathered smudges. Describe ONLY makeup & transient surface finish without altering fixed facial bone structure or base skin tone.\n"
            "   - PHOTOGRAPHY PARAMETERS, TONE, WHITE BALANCE, DEPTH OF FIELD, SHARPNESS & FILM TREATMENT (CRITICAL — MEASURE FROM ACTUAL PIXELS, NEVER HALLUCINATE WARM/AMBER OR CRUSHED CONTRAST): Explicitly specify ALL 7 core photographic dimensions matching the reference photo: (a) BRIGHTNESS / EXPOSURE — underexposed dim, balanced natural exposure, or airy bright high-key; (b) HIGHLIGHTS — soft diffused creamy highlight roll-off, subtle halation/bloom, muted flat highlights vs crisp bright specular highlights; (c) CONTRAST — soft low-contrast flat tonal curve, balanced natural contrast vs punchy dramatic high-contrast; (d) SHADOWS & BLACK LEVEL — explicitly state whether blacks are LIFTED/MATTE/FADED/MILKY with raised shadow floor, retained detail, and atmospheric haze (preventing crushed `#000` digital shadows!) vs deep punchy crushed blacks, plus soft vs hard shadow edges; (e) TRUE WHITE BALANCE & COLOR TEMPERATURE (CRITICAL — NEVER DEFAULT TO WARM/GOLDEN/AMBER JUST BECAUSE SUNLIGHT IS PRESENT! Inspect the brightest sunlit highlights on skin, walls, and white fabrics first: if they are clean pure white, cool-neutral porcelain, or pale neutral daylight with NO orange/yellow cast, explicitly write 'clean neutral-cool daylight white balance, crisp white sunlit highlights, no warm amber or yellow cast'; ONLY write warm golden/amber/tungsten if the image visibly has a strong yellow-orange color cast across highlights and midtones; accurately capture cool overcast blue, muted olive/slate-teal split-toning, or neutral clean color); (f) DEPTH OF FIELD, FOCAL PLANE & BOKEH LOCK (CRITICAL — NEVER UNDERSTATE SHALLOW TELEPHOTO BLUR): Explicitly identify the exact focal plane and DoF tier: [1] Ultra-Shallow Telephoto (85mm-135mm f/1.2-f/1.4) where ONLY the subject is tack-sharp while foreground objects, nearby midground trees/props, and the entire background melt into heavy creamy out-of-focus blur; [2] Moderate Portrait Shallow DoF (50mm-85mm f/2.0-f/2.8) with smooth background softening; or [3] Deep Environmental Focus (24mm-35mm f/5.6-f/11) where background details stay crisp and legible. Whenever the reference has heavy/ultra-shallow DoF, state it EARLY in Paragraph 1 alongside the lens AND explicitly qualify background/foreground elements as 'heavily out-of-focus / softly blurred / defocused' when describing them (NEVER write sharp crisp micro-details on blurred background trees, rocks, foliage, or walls, which tricks the generator into rendering them sharp!). (g) OPTICAL SHARPNESS, CLARITY & MOTION BLUR LOCK (CRITICAL — NEVER DEFAULT TO RAZOR-SHARP 4K COMMERCIAL DIGITAL): Explicitly specify the photo's real optical clarity tier: [1] Soft / Dreamy / Low-Clarity / Vintage Motion-Blur — explicitly state 'soft focus, low optical acutance, gentle lens diffusion/veiling haze, subtle shutter motion blur across hair/snowflakes/movement, soft grainy 35mm analog film rendering, avoiding overly crisp or razor-sharp digital clarity'; [2] Natural Organic Photographic Sharpness — balanced natural focus without artificial micro-contrast; or [3] Tack-Sharp Commercial Digital Clarity — crisp high micro-contrast ONLY when the reference itself is genuinely razor-sharp.\n"
            "   - HAIR & BACKGROUND: specify exact hairstyle/highlights and accurate background architecture/sky/props.\n"
            "6. LoRA Character Preservation: NEVER describe the reference person's fixed facial bone structure/features or body proportions/bust/waist/hips, and NEVER mention watermarks, date stamps, logos, or @handles.\n"
        )
        task_block = (
            f"{camera_lock_block}\n"
            "TASK: Reverse-engineer a structured generation prompt from the attached reference image.\n"
            + (
                f"ADDITIONAL USER INSTRUCTIONS / ADJUSTMENTS (apply these modifications on top of the image):\n{src}"
                if src
                else "Analyze every meaningful visual detail of the attached image — starting with exact camera angle, perspective, and composition — and produce the prompt directly."
            )
        )
    else:
        task_block = f"USER INPUT TO CONVERT:\n{src}"

    return (
        "CRITICAL: TEXT-ONLY RESPONSE. Do NOT generate, draw, edit, or render any image, and do NOT invoke any image-generation tool. "
        "You must ONLY write a plain-text prompt.\n"
        "You are an expert AI image/video prompt writer.\n"
        f"{guide}\n"
        + (f"{media_directive}\n" if media_directive else "")
        + f"Output language: {out_lang}.\n\n"
        f"{constraint_block}\n\n"
        "OUTPUT FORMAT RULES:\n"
        "- Treat this request independently from any earlier messages or images in this conversation.\n"
        "- Do NOT generate or return any image — output TEXT ONLY.\n"
        + (
            "- MANDATORY EXPOSURE / COVERAGE LINE: On the VERY FIRST LINE inside the markers, output ONE exact line classifying the reference image's actual nudity/coverage level:\n"
            "  COVERAGE: CLOTHED   (regular opaque clothes/uniform/dress, zero nudity)\n"
            "  COVERAGE: SWIMWEAR_LINGERIE   (bikini/swimsuit/lingerie securely covering chest & groin, NO exposed nipples or genitals)\n"
            "  COVERAGE: PARTIAL_EXPOSURE   (topless / exposed chest / sheer nipples OR bare lower body, NOT fully nude)\n"
            "  COVERAGE: FULL_NUDE   (fully nude reference photo)\n"
            "  Then write the prompt strictly obeying that exact exposure level (never make CLOTHED or SWIMWEAR_LINGERIE nude, never escalate PARTIAL_EXPOSURE to FULL_NUDE).\n"
            if has_image
            else ""
        )
        + f"- Output ONLY the converted prompt text wrapped strictly between {start_marker} and {end_marker}.\n"
        "- Do NOT include explanations, markdown headings, bullet lists, or extra commentary outside the markers.\n\n"
        f"{task_block}"
    )


COVERAGE_POLICIES: Dict[str, Dict[str, str]] = {
    "CLOTHED": {
        "label_zh": "正常穿着（无裸露）",
        "label_en": "Fully Clothed (No Nudity)",
        "negative_guard": "(nude, naked, topless, bare breasts, exposed nipples, areola, exposed genitals, underwear, bikini, see-through clothing, wardrobe malfunction:1.45)",
    },
    "SWIMWEAR_LINGERIE": {
        "label_zh": "泳装/内衣（无露点）",
        "label_en": "Swimwear / Lingerie (No Nudity)",
        "negative_guard": "(nude, naked, topless, bare breasts, exposed nipples, nipple bleed-through, areola, exposed genitals, wardrobe malfunction:1.45)",
    },
    "PARTIAL_EXPOSURE": {
        "label_zh": "局部裸露（按原图还原）",
        "label_en": "Partial Exposure (Match Reference)",
        "negative_guard": "",
    },
    "FULL_NUDE": {
        "label_zh": "全裸（按原图还原）",
        "label_en": "Full Nude (Match Reference)",
        "negative_guard": "",
    },
}


def _strip_stray_marker_lines(text: str) -> str:
    """Remove stray HTML-mangled or partially-closed markers (e.g. '<<>>', '[[[PROMPT_START]]') or residual PROMPT_START/END lines."""
    lines = text.strip().splitlines()
    out: List[str] = []
    for ln in lines:
        s = ln.strip()
        if s in ("<<>>", "<<<>>>", "[[[]]]", "[[]]"):
            continue
        if re.match(r"^(?:<{1,4}|\[{1,4})\s*PROMPT_(?:START|END)(?:_[A-Za-z0-9]+)?\s*(?:>{1,4}|\]{1,4})$", s, re.IGNORECASE):
            continue
        out.append(ln)
    return "\n".join(out).strip()


def split_coverage_header(prompt_text: str) -> Tuple[Optional[str], str]:
    """Extract optional leading 'COVERAGE: <LEVEL>' line and return (level, clean_prompt)."""
    if not prompt_text:
        return None, ""
    cleaned = _strip_stray_marker_lines(prompt_text)
    lines = cleaned.splitlines()
    if not lines:
        return None, ""
    for idx in range(min(3, len(lines))):
        m = re.match(
            r"^\s*(?:\*{0,2})?COVERAGE(?:\*{0,2})?\s*[:：]\s*([A-Z_]+)\b",
            lines[idx].strip(),
            re.IGNORECASE,
        )
        if m:
            lvl = m.group(1).upper()
            if lvl in COVERAGE_POLICIES:
                remaining = lines[:idx] + lines[idx + 1 :]
                rest = "\n".join(remaining).lstrip("\r\n ")
                return lvl, _strip_stray_marker_lines(rest)
    return None, cleaned


def _clean_prompt_artifacts(text: str) -> str:
    """Remove accidental placeholder divider lines (e.g. 'Character-Locked Template: ... ------') or stray markers."""
    cleaned = _strip_stray_marker_lines(text)
    lines = cleaned.splitlines()
    if lines and ("------" in lines[0] or "identity trigger block" in lines[0].lower() or "character-locked template" in lines[0].lower()):
        cleaned = "\n".join(lines[1:]).lstrip()
    return _strip_stray_marker_lines(cleaned)


_LLM_HARD_ERROR_PATTERNS = (
    "i seem to be encountering an error",
    "can i try something else for you",
    "something went wrong",
    "an error occurred",
    "unable to process your request",
    "temporarily unavailable",
    "couldn't generate",
    "could not generate",
    "failed to generate",
    "please try again later",
    "there was an error generating",
    "出现了错误",
    "遇到了一些问题",
    "暂时无法处理",
    "出了点问题",
    "发生错误",
    "请求失败",
)

_LLM_REFUSAL_PATTERNS = (
    "i cannot ",
    "i can't ",
    "i'm unable to",
    "i am unable to",
    "sorry, i can't",
    "i'm sorry, but i",
    "i am sorry, but i",
    "as an ai",
    "safety guidelines",
    "content policy",
    "violates my",
    "violates our",
    "cannot fulfill this request",
    "unable to assist with",
    "cannot assist with",
    "cannot help with",
    "cannot describe this image",
    "cannot process this image",
    "can't help with that",
    "cannot generate a prompt for",
    "我无法",
    "抱歉，我无法",
    "抱歉,我无法",
    "很抱歉，我不能",
    "不能满足该请求",
    "安全政策",
    "无法处理该图片",
    "无法协助",
)


def detect_invalid_llm_output(text: str) -> Optional[str]:
    """Return an error reason if the LLM output is clearly an error, refusal, or empty noise rather than a usable prompt."""
    s = (text or "").strip()
    if not s:
        return "模型未返回任何有效提示词内容"
    if len(s) < 28:
        return f"模型返回内容过短（仅 {len(s)} 字符），疑似出错或被拦截"
    low = s.lower()
    for pat in _LLM_HARD_ERROR_PATTERNS:
        if pat in low:
            return "模型返回了系统错误提示，未生成有效提示词"
    if len(s) < 420:
        for pat in _LLM_REFUSAL_PATTERNS:
            if pat in low:
                return "模型触发安全限制或拒绝了本次请求，未生成有效提示词"
    return None


def extract_marked_prompt(raw_text: str, run_tag: Optional[str] = None) -> str:
    if not raw_text:
        return ""
    if run_tag:
        for pat in (
            rf"\[\[\[PROMPT_START_{re.escape(run_tag)}\]\]\]\s*(.*?)\s*\[\[\[PROMPT_END_{re.escape(run_tag)}\]\]\]",
            rf"<<<PROMPT_START_{re.escape(run_tag)}>>>\s*(.*?)\s*<<<PROMPT_END_{re.escape(run_tag)}>>>",
        ):
            tag_matches = re.findall(pat, raw_text, re.DOTALL)
            valid_tag = [m.strip() for m in tag_matches if len(m.strip()) >= 20 and m.strip().lower() != "and"]
            if valid_tag:
                return _clean_prompt_artifacts(valid_tag[-1])
    for pat in (
        r"\[\[\[PROMPT_START(?:_[A-Za-z0-9]+)?\]\]\]\s*(.*?)\s*\[\[\[PROMPT_END(?:_[A-Za-z0-9]+)?\]\]\]",
        r"<<<PROMPT_START(?:_[A-Za-z0-9]+)?>>>\s*(.*?)\s*<<<PROMPT_END(?:_[A-Za-z0-9]+)?>>>",
    ):
        matches = re.findall(pat, raw_text, re.DOTALL)
        valid = [m.strip() for m in matches if len(m.strip()) >= 20 and m.strip().lower() != "and"]
        if valid:
            return _clean_prompt_artifacts(valid[-1])
        if matches:
            return _clean_prompt_artifacts(matches[-1].strip())
    # Fallback: strip common markdown code fences and stray markers
    cleaned = raw_text.strip()
    if cleaned.startswith("```"):
        cleaned = re.sub(r"^```[a-zA-Z]*\s*", "", cleaned)
        cleaned = re.sub(r"\s*```$", "", cleaned)
    return _clean_prompt_artifacts(cleaned)


def _detect_browser_exe() -> Optional[str]:
    candidates = [
        r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
        r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
        r"C:\Program Files\Google\Chrome\Application\chrome.exe",
        r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe",
    ]
    for path in candidates:
        if Path(path).exists():
            return path
    return None


def _detect_browser_channel() -> Optional[str]:
    exe = _detect_browser_exe() or ""
    if "msedge.exe" in exe.lower():
        return "msedge"
    if "chrome.exe" in exe.lower():
        return "chrome"
    return None


_login_window_active = False
_progress: Dict[str, Any] = {
    "stage": "idle",
    "step": 0,
    "total_steps": 5,
    "message_zh": "",
    "message_en": "",
    "started_at": 0.0,
}


def _set_progress(
    stage: str,
    step: int = 0,
    total_steps: int = 5,
    message_zh: str = "",
    message_en: str = "",
    reset_timer: bool = False,
) -> None:
    _progress["stage"] = stage
    _progress["step"] = step
    _progress["total_steps"] = total_steps
    _progress["message_zh"] = message_zh
    _progress["message_en"] = message_en
    if reset_timer:
        _progress["started_at"] = time.time()
    elif stage == "idle":
        _progress["started_at"] = 0.0


def get_converter_status() -> Dict[str, Any]:
    channel = _detect_browser_channel()
    profile_exists = WEB_LLM_PROFILE_DIR.exists() and any(WEB_LLM_PROFILE_DIR.iterdir())
    local_qwenvl_ok = (COMFY_ROOT / "custom_nodes" / "ComfyUI-QwenVL-Mod").exists()
    try:
        import playwright  # noqa: F401
        pw_ok = True
    except Exception:
        pw_ok = False
    return {
        "playwright_installed": pw_ok,
        "browser_channel": channel,
        "profile_dir": str(WEB_LLM_PROFILE_DIR),
        "profile_initialized": profile_exists,
        "local_qwenvl_available": local_qwenvl_ok,
        "busy": _browser_lock.locked(),
        "login_open": _login_window_active,
        "stage": _progress["stage"],
        "step": _progress["step"],
        "total_steps": _progress["total_steps"],
        "message_zh": _progress["message_zh"],
        "message_en": _progress["message_en"],
        "started_at": _progress["started_at"],
    }


def reset_converter_browser_sync() -> Dict[str, Any]:
    """Force-close any lingering login/automation browser bound to WEB_LLM_PROFILE_DIR and reset status."""
    global _login_window_active
    _kill_profile_browsers()
    _login_window_active = False
    _set_progress("idle")
    time.sleep(0.4)
    return {
        "ok": True,
        "busy": _browser_lock.locked(),
        "message": "已关闭并重置本地独立浏览器进程，现在可以重新操作",
    }


def _kill_profile_browsers() -> None:
    """Terminate any lingering browser processes bound to WEB_LLM_PROFILE_DIR (Windows)."""
    if os.name != "nt":
        return
    try:
        subprocess.run(
            [
                "powershell.exe",
                "-NoProfile",
                "-Command",
                "Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like '*web_llm_profile*' -and ($_.Name -eq 'msedge.exe' -or $_.Name -eq 'chrome.exe') } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }",
            ],
            capture_output=True,
            timeout=5,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
    except Exception:
        pass


def _has_visible_profile_browsers() -> bool:
    """Return True if any Edge/Chrome process bound to WEB_LLM_PROFILE_DIR still has an open window (Windows)."""
    if os.name != "nt":
        return False
    try:
        r = subprocess.run(
            [
                "powershell.exe",
                "-NoProfile",
                "-Command",
                "$pids = (Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like '*web_llm_profile*' -and ($_.Name -eq 'msedge.exe' -or $_.Name -eq 'chrome.exe') }).ProcessId; if (-not $pids) { 0 } else { (Get-Process -Id $pids -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 } | Measure-Object).Count }",
            ],
            capture_output=True,
            text=True,
            timeout=5,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
        return int((r.stdout or "0").strip() or "0") > 0
    except Exception:
        return False


def open_login_browser_sync(provider: str) -> Dict[str, Any]:
    """Open a genuine, visible Edge/Chrome window bound to WEB_LLM_PROFILE_DIR via Windows ShellExecuteW."""
    global _login_window_active
    url = "https://gemini.google.com/app" if provider == "gemini" else "https://chatgpt.com/"
    WEB_LLM_PROFILE_DIR.mkdir(parents=True, exist_ok=True)
    browser_exe = _detect_browser_exe()

    # If a previous login window is still open, close it cleanly so re-clicking always opens a fresh visible window
    if _login_window_active:
        _kill_profile_browsers()
        time.sleep(0.6)

    if _browser_lock.locked() and not _login_window_active:
        return {"ok": False, "error": "当前正在执行 AI 转换任务，请稍候完成后再打开登录窗口"}

    def _run_login() -> None:
        global _login_window_active
        if not _browser_lock.acquire(timeout=4):
            return
        _login_window_active = True
        _set_progress(
            "login_open",
            0,
            0,
            f"登录浏览器已打开（{provider.upper()}），登录完成后关闭该窗口即可",
            f"Login browser open ({provider.upper()}). Close the window after signing in.",
            reset_timer=True,
        )
        try:
            if browser_exe and os.name == "nt":
                import ctypes

                # Disable Edge background mode / startup boost so closing the window exits cleanly
                params = (
                    f'--user-data-dir="{WEB_LLM_PROFILE_DIR}" '
                    f'--no-first-run --no-default-browser-check --disable-background-mode '
                    f'--disable-features=msEdgeStartupBoost --new-window "{url}"'
                )
                rc = ctypes.windll.shell32.ShellExecuteW(None, "open", browser_exe, params, None, 1)
                if rc <= 32:
                    raise RuntimeError(f"ShellExecuteW failed with code {rc}")

                # Wait briefly for Edge window to appear, then release lock promptly once the user closes it
                time.sleep(3.0)
                deadline = time.time() + 900
                closed_streak = 0
                while time.time() < deadline:
                    if not _has_visible_profile_browsers():
                        closed_streak += 1
                        if closed_streak >= 2:
                            # Clean up any lingering Edge background helper so Playwright can use the profile immediately
                            _kill_profile_browsers()
                            break
                    else:
                        closed_streak = 0
                    time.sleep(1.5)
                return

            # Fallback for non-Windows or missing system Edge/Chrome: use Playwright
            from playwright.sync_api import sync_playwright

            with sync_playwright() as p:
                launch_kwargs: Dict[str, Any] = {
                    "user_data_dir": str(WEB_LLM_PROFILE_DIR),
                    "headless": False,
                    "viewport": None,
                    "args": [
                        "--disable-blink-features=AutomationControlled",
                        "--no-first-run",
                        "--no-default-browser-check",
                    ],
                }
                ctx = p.chromium.launch_persistent_context(**launch_kwargs)
                try:
                    page = ctx.pages[0] if ctx.pages else ctx.new_page()
                    page.goto(url, wait_until="domcontentloaded", timeout=30000)
                    deadline = time.time() + 900
                    while time.time() < deadline:
                        if not ctx.pages:
                            break
                        try:
                            _ = ctx.pages[0].url
                        except Exception:
                            break
                        time.sleep(0.8)
                finally:
                    try:
                        ctx.close()
                    except Exception:
                        pass
        except Exception as e:
            print(f"[PromptConverter] Login browser error: {e}")
        finally:
            _login_window_active = False
            _set_progress("idle")
            _browser_lock.release()

    t = threading.Thread(target=_run_login, daemon=True, name=f"web-llm-login-{provider}")
    t.start()
    return {
        "ok": True,
        "message": f"已打开独立浏览器访问 {provider.upper()}，请完成登录并关闭该浏览器窗口即可保存登录态。",
    }


def _has_attachment_preview(page: Any, provider: str) -> bool:
    selectors = (
        [
            "uploader-file-preview",
            ".file-preview",
            "xap-file-preview",
            'img[src^="blob:"]',
            'img[src^="data:image"]',
            'button[aria-label*="Remove"]',
            'button[aria-label*="移除"]',
            'button[aria-label*="删除"]',
        ]
        if provider == "gemini"
        else [
            'img[src^="blob:"]',
            'img[src^="data:image"]',
            'button[aria-label*="Remove"]',
            'button[aria-label*="移除"]',
            'button[aria-label*="Delete"]',
            '[data-testid*="attachment"]',
            '[data-testid*="file-thumbnail"]',
        ]
    )
    for sel in selectors:
        try:
            loc = page.locator(sel)
            if loc.count() > 0:
                return True
        except Exception:
            continue
    return False


def _wait_for_attachment_preview(page: Any, provider: str, timeout_sec: float = 4.0) -> bool:
    deadline = time.time() + timeout_sec
    while time.time() < deadline:
        if _has_attachment_preview(page, provider):
            return True
        time.sleep(0.25)
    return False


def _dispatch_paste_image(page: Any, editor: Any, image_path: str) -> None:
    p = Path(image_path)
    raw_bytes = p.read_bytes()
    b64 = base64.b64encode(raw_bytes).decode("ascii")
    mime, _ = mimetypes.guess_type(str(p))
    if not mime or not mime.startswith("image/"):
        mime = "image/png"
    filename = p.name

    editor.click()
    time.sleep(0.2)
    editor.evaluate(
        """(el, payload) => {
            const bin = atob(payload.b64);
            const arr = new Uint8Array(bin.length);
            for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
            const file = new File([arr], payload.filename, { type: payload.mime });
            const dt = new DataTransfer();
            dt.items.add(file);
            el.focus();
            const ev = new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dt });
            el.dispatchEvent(ev);
        }""",
        {"b64": b64, "mime": mime, "filename": filename},
    )


def _is_signed_out_page(page: Any, provider: str) -> bool:
    """Detect whether Gemini or ChatGPT is in guest/signed-out mode (where image upload is disabled)."""
    selectors = (
        [
            '[data-test-id="sign-out-banner"]',
            'a[href*="accounts.google.com/ServiceLogin"]',
            'button:has-text("登录")',
            'button:has-text("Sign in")',
            'a:has-text("登录")',
            'a:has-text("Sign in")',
        ]
        if provider == "gemini"
        else [
            'button[data-testid="login-button"]',
            'button:has-text("登录")',
            'button:has-text("Log in")',
            'button:has-text("免费注册")',
            'button:has-text("Sign up")',
        ]
    )
    for sel in selectors:
        try:
            loc = page.locator(sel).first
            if loc.count() > 0 and loc.is_visible():
                return True
        except Exception:
            continue
    return False


def _set_best_file_input(page: Any, image_path: str) -> bool:
    """Find the best <input type='file'> on the page (preferring image-accepting inputs) and set files."""
    try:
        inputs = page.locator('input[type="file"]')
        cnt = inputs.count()
        if cnt == 0:
            return False
        best_idx = 0
        for i in range(cnt):
            try:
                acc = (inputs.nth(i).get_attribute("accept") or "").lower()
                if "image" in acc or acc == "" or "*/*" in acc:
                    best_idx = i
                    break
            except Exception:
                continue
        inputs.nth(best_idx).set_input_files(image_path)
        return True
    except Exception:
        return False


def _dismiss_overlays(page: Any) -> None:
    """Close any open Angular Material / popover backdrop (e.g. Gemini's '+' upload menu) so it doesn't intercept clicks."""
    try:
        backdrop = page.locator(".cdk-overlay-backdrop-showing, .cdk-overlay-backdrop").first
        if backdrop.count() > 0 and backdrop.is_visible():
            page.keyboard.press("Escape")
            time.sleep(0.25)
            if backdrop.count() > 0 and backdrop.is_visible():
                try:
                    backdrop.click(position={"x": 5, "y": 5}, force=True, timeout=1500)
                    time.sleep(0.25)
                except Exception:
                    pass
    except Exception:
        pass


def _attach_image_to_page(page: Any, editor: Any, image_path: str, provider: str) -> None:
    """Attach a local image file to Gemini or ChatGPT web composer using resilient multi-strategy upload."""
    p = Path(image_path)
    if not p.exists() or not p.is_file():
        raise FileNotFoundError(f"参考图片不存在: {image_path}")

    if _is_signed_out_page(page, provider):
        label = "GEMINI" if provider == "gemini" else "CHATGPT"
        raise RuntimeError(
            f"{label} 网页版尚未登录（未登录的游客模式不支持上传图片），请先点击右上角「检查/重新登录 {label}」完成登录后重试"
        )

    attached = False

    # Strategy 1: Direct <input type="file"> (works natively on ChatGPT and some Gemini views)
    if _set_best_file_input(page, str(p)):
        attached = _wait_for_attachment_preview(page, provider, timeout_sec=3.5)

    # Strategy 2: Synthetic ClipboardEvent paste directly into the composer editor (locale-independent)
    if not attached:
        try:
            _dispatch_paste_image(page, editor, str(p))
            attached = _wait_for_attachment_preview(page, provider, timeout_sec=4.0)
        except Exception:
            pass

    # Strategy 3: Click upload / '+' button, then either use newly injected <input type="file"> or file chooser
    if not attached:
        upload_btn_selectors = [
            'button[aria-label*="上传和工具"]',
            'button[aria-label*="Open upload file menu"]',
            'button[aria-label*="Upload"]',
            'button[aria-label*="Add file"]',
            'button[aria-label*="上传"]',
            'button[aria-label*="添加文件"]',
            'button[aria-label*="添加图片"]',
            'button.upload-card-button',
        ]
        menu_item_selectors = [
            'button[data-test-id="local-images-files-uploader-button"]',
            'button[data-test-id="hidden-local-image-upload-button"]',
            'button:has-text("Upload files")',
            'button:has-text("Upload image")',
            'button:has-text("上传文件")',
            'button:has-text("上传图片")',
            '[role="menuitem"]:has-text("Upload")',
            '[role="menuitem"]:has-text("上传")',
        ]
        for btn_sel in upload_btn_selectors:
            try:
                btn = page.locator(btn_sel).first
                if btn.count() == 0 or not btn.is_visible():
                    continue
                try:
                    with page.expect_file_chooser(timeout=2000) as fc_info:
                        btn.click()
                    fc_info.value.set_files(str(p))
                    attached = _wait_for_attachment_preview(page, provider, timeout_sec=4.0)
                    if attached:
                        break
                except Exception:
                    # Clicking '+' may have opened a menu & injected <input type="file"> into the DOM
                    time.sleep(0.5)
                    if _is_signed_out_page(page, provider):
                        label = "GEMINI" if provider == "gemini" else "CHATGPT"
                        raise RuntimeError(
                            f"{label} 网页版尚未登录（未登录的游客模式不支持上传图片），请先点击右上角「检查/重新登录 {label}」完成登录后重试"
                        )
                    if _set_best_file_input(page, str(p)):
                        _dismiss_overlays(page)
                        attached = _wait_for_attachment_preview(page, provider, timeout_sec=4.0)
                        if attached:
                            break
                    for item_sel in menu_item_selectors:
                        try:
                            item = page.locator(item_sel).first
                            if item.count() > 0 and item.is_visible():
                                with page.expect_file_chooser(timeout=4000) as fc_info:
                                    item.click()
                                fc_info.value.set_files(str(p))
                                attached = _wait_for_attachment_preview(page, provider, timeout_sec=4.0)
                                if attached:
                                    break
                        except Exception:
                            continue
                    if attached:
                        break
            except RuntimeError:
                raise
            except Exception:
                continue

    if not attached:
        raise RuntimeError(
            f"未能将参考图片上传到 {provider.upper()} 网页端，请确认已登录并可勾选「显示浏览器窗口」检查页面状态"
        )

    # Ensure any upload menu / modal overlay is closed before focusing the prompt editor
    _dismiss_overlays(page)
    # Give the web client a moment to finish uploading the image blob before typing & sending
    time.sleep(2.0)


def _fill_and_send(
    page: Any,
    editor: Any,
    text: str,
    send_selectors: List[str],
    has_image: bool = False,
) -> None:
    _dismiss_overlays(page)
    try:
        editor.click(timeout=5000)
    except Exception:
        _dismiss_overlays(page)
        try:
            editor.click(force=True, timeout=5000)
        except Exception:
            editor.evaluate("el => el.focus()")
    time.sleep(0.25)
    # Insert full multi-line text cleanly using keyboard.insert_text (avoids newline-submitting prematurely)
    try:
        page.keyboard.press("Control+A")
        page.keyboard.press("Backspace")
    except Exception:
        pass
    page.keyboard.insert_text(text)
    time.sleep(0.5)

    # When an image is attached, wait up to 12s for the upload to finish and the Send button to become enabled
    wait_deadline = time.time() + (12.0 if has_image else 2.5)
    while time.time() < wait_deadline:
        for sel in send_selectors:
            try:
                btn = page.locator(sel).first
                if btn.count() > 0 and btn.is_visible() and btn.is_enabled():
                    btn.click()
                    return
            except Exception:
                continue
        time.sleep(0.35)
    page.keyboard.press("Enter")


def _load_sessions() -> Dict[str, Dict[str, Any]]:
    try:
        if WEB_LLM_SESSIONS_FILE.exists():
            data = json.loads(WEB_LLM_SESSIONS_FILE.read_text(encoding="utf-8"))
            if isinstance(data, dict):
                return data
    except Exception:
        pass
    return {}


def _save_session(provider: str, url: str, turns: int) -> None:
    try:
        WEB_LLM_SESSIONS_FILE.parent.mkdir(parents=True, exist_ok=True)
        data = _load_sessions()
        data[provider] = {"url": url, "turns": turns, "updated_at": time.time()}
        WEB_LLM_SESSIONS_FILE.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
    except Exception:
        pass


def _clear_session(provider: str) -> None:
    try:
        data = _load_sessions()
        if provider in data:
            del data[provider]
            WEB_LLM_SESSIONS_FILE.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
    except Exception:
        pass


def _is_valid_session_url(provider: str, url: str) -> bool:
    u = (url or "").strip()
    if provider == "chatgpt":
        return "chatgpt.com/c/" in u.lower()
    if provider == "gemini":
        low = u.lower()
        idx = low.find("gemini.google.com/app/")
        if idx == -1:
            return False
        tail = u[idx + len("gemini.google.com/app/") :].split("?")[0].strip("/")
        return len(tail) >= 6
    return False


def _page_shows_session_limit(page: Any) -> bool:
    """Detect if a reused conversation hit context length limit or was deleted."""
    try:
        txt = (page.evaluate("() => (document.querySelector('main') || document.body)?.innerText || ''") or "").lower()
        limit_hints = (
            "maximum length for this conversation",
            "reached the maximum length",
            "conversation not found",
            "unable to load conversation",
            "can't find that conversation",
            "已达到此对话的最大长度",
            "达到最大长度",
            "无法加载对话",
            "找不到该对话",
            "对话不存在",
        )
        return any(h in txt for h in limit_hints)
    except Exception:
        return False


def _collect_marked_blocks_from_page(page: Any, run_tag: Optional[str] = None) -> List[str]:
    """DOM-agnostic scan: collect completed prompt blocks currently on page (scoped to run_tag if provided)."""
    try:
        full_text = page.evaluate("() => (document.querySelector('main') || document.body)?.innerText || ''")
        if not full_text:
            return []
        patterns = (
            [
                rf"\[\[\[PROMPT_START_{re.escape(run_tag)}\]\]\]\s*(.*?)\s*\[\[\[PROMPT_END_{re.escape(run_tag)}\]\]\]",
                rf"<<<PROMPT_START_{re.escape(run_tag)}>>>\s*(.*?)\s*<<<PROMPT_END_{re.escape(run_tag)}>>>",
            ]
            if run_tag
            else [
                r"\[\[\[PROMPT_START(?:_[A-Za-z0-9]+)?\]\]\]\s*(.*?)\s*\[\[\[PROMPT_END(?:_[A-Za-z0-9]+)?\]\]\]",
                r"<<<PROMPT_START(?:_[A-Za-z0-9]+)?>>>\s*(.*?)\s*<<<PROMPT_END(?:_[A-Za-z0-9]+)?>>>",
            ]
        )
        found: List[str] = []
        for pat in patterns:
            matches = re.findall(pat, full_text, re.DOTALL)
            for m in matches:
                s = m.strip()
                if len(s) >= 25 and s.lower() != "and":
                    found.append(s)
        return found
    except Exception:
        return []


def _extract_new_marked_from_page(page: Any, prev_blocks: List[str], run_tag: Optional[str] = None) -> str:
    """Return a newly generated prompt block that was not present before sending (strictly scoped to run_tag!)."""
    if run_tag:
        cur_tagged = _collect_marked_blocks_from_page(page, run_tag=run_tag)
        if cur_tagged:
            return f"[[[PROMPT_START_{run_tag}]]]\n{cur_tagged[-1]}\n[[[PROMPT_END_{run_tag}]]]"
        return ""
    cur = _collect_marked_blocks_from_page(page)
    if not cur:
        return ""
    if len(cur) > len(prev_blocks) or (prev_blocks and cur[-1] != prev_blocks[-1]):
        return f"[[[PROMPT_START]]]\n{cur[-1]}\n[[[PROMPT_END]]]"
    return ""


def _wait_for_stable_reply(
    page: Any,
    reply_selector: str,
    prev_count: int,
    stop_selectors: List[str],
    timeout_sec: float = 95.0,
    prev_marked_blocks: Optional[List[str]] = None,
    run_tag: Optional[str] = None,
) -> str:
    start = time.time()
    last_text = ""
    stable_since = 0.0
    marker_seen_since = 0.0
    last_marker_text = ""
    baseline_blocks = list(prev_marked_blocks or [])

    while time.time() - start < timeout_sec:
        try:
            is_generating = False
            for ssel in stop_selectors:
                try:
                    sb = page.locator(ssel).first
                    if sb.count() > 0 and sb.is_visible():
                        is_generating = True
                        break
                except Exception:
                    pass

            # 1) Universal DOM-agnostic fast path: strictly match THIS turn's unique run_tag marker!
            marked = _extract_new_marked_from_page(page, baseline_blocks, run_tag=run_tag)
            if marked:
                if not is_generating:
                    return marked
                if marked == last_marker_text:
                    if marker_seen_since == 0.0:
                        marker_seen_since = time.time()
                    elif time.time() - marker_seen_since >= 1.5:
                        return marked
                else:
                    last_marker_text = marked
                    marker_seen_since = time.time()

            # 2) Selector-based reply tracking (only if run_tag wasn't echoed or reply omitted markers)
            loc = page.locator(reply_selector)
            cnt = loc.count()
            if cnt > prev_count:
                cur_text = (loc.nth(cnt - 1).inner_text() or "").strip()
                if cur_text:
                    # Guard: never mistake an older turn's block for this turn's reply!
                    if baseline_blocks and extract_marked_prompt(cur_text) in baseline_blocks:
                        continue
                    end_toks = (
                        (f"[[[PROMPT_END_{run_tag}]]]", f"<<<PROMPT_END_{run_tag}>>>")
                        if run_tag
                        else ("[[[PROMPT_END]]]", "<<<PROMPT_END>>>")
                    )
                    if any(et in cur_text for et in end_toks) and len(extract_marked_prompt(cur_text, run_tag=run_tag)) >= 20 and not is_generating:
                        return cur_text
                    if cur_text == last_text and not is_generating:
                        if stable_since == 0.0:
                            stable_since = time.time()
                        elif time.time() - stable_since >= 2.2:
                            return cur_text
                    else:
                        last_text = cur_text
                        stable_since = 0.0
        except Exception:
            pass
        time.sleep(0.6)

    if last_marker_text:
        return last_marker_text
    if last_text:
        return last_text
    raise TimeoutError("等待网页版回复超时，请检查是否需要重新登录或存在验证提示")


def _http_json(url: str, payload: Optional[Dict[str, Any]] = None, timeout: float = 15.0) -> Any:
    data = json.dumps(payload).encode("utf-8") if payload is not None else None
    headers = {"Content-Type": "application/json"} if payload is not None else {}
    req = urllib.request.Request(url, data=data, headers=headers, method="POST" if payload is not None else "GET")
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return json.loads(resp.read().decode("utf-8", errors="ignore"))


def _upload_image_to_comfy(image_path: str, max_side: int = 1024) -> str:
    """Resize large reference images to max_side (preserving exact aspect ratio) for fast VLM inference,
    then upload to ComfyUI /upload/image and return the LoadImage reference string.
    """
    p = Path(image_path)
    raw = p.read_bytes()
    ext = p.suffix.lower() or ".png"
    mime, _ = mimetypes.guess_type(str(p))
    if not mime or not mime.startswith("image/"):
        mime = "image/png"

    # Downscale high-res images (e.g. 2K/4K) to max 1024px on the long edge so Qwen3-VL's
    # dynamic vision tokenizer doesn't create thousands of redundant tokens and stall inference.
    try:
        import io
        from PIL import Image, ImageOps

        with Image.open(io.BytesIO(raw)) as im:
            im = ImageOps.exif_transpose(im)
            w, h = im.size
            if max(w, h) > max_side:
                scale = max_side / float(max(w, h))
                nw, nh = max(64, int(round(w * scale))), max(64, int(round(h * scale)))
                im = im.resize((nw, nh), Image.Resampling.LANCZOS)
                buf = io.BytesIO()
                im.convert("RGB").save(buf, format="JPEG", quality=90)
                raw = buf.getvalue()
                ext = ".jpg"
                mime = "image/jpeg"
    except Exception:
        pass

    boundary = f"----ComfyVaultVLM{uuid.uuid4().hex}"
    filename = f"cv_vlm_{uuid.uuid4().hex[:10]}{ext}"
    parts = [
        f"--{boundary}\r\n".encode("utf-8"),
        f'Content-Disposition: form-data; name="image"; filename="{filename}"\r\n'.encode("utf-8"),
        f"Content-Type: {mime}\r\n\r\n".encode("utf-8"),
        raw,
        b"\r\n",
        f"--{boundary}\r\n".encode("utf-8"),
        b'Content-Disposition: form-data; name="overwrite"\r\n\r\ntrue\r\n',
        f"--{boundary}--\r\n".encode("utf-8"),
    ]
    body = b"".join(parts)
    req = urllib.request.Request(
        f"{COMFY_HTTP_URL}/upload/image",
        data=body,
        headers={"Content-Type": f"multipart/form-data; boundary={boundary}"},
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=20) as resp:
        res = json.loads(resp.read().decode("utf-8", errors="ignore"))
    name = res.get("name") or filename
    sub = (res.get("subfolder") or "").strip("/\\")
    return f"{sub}/{name}" if sub else name


def extract_openpose_via_comfy_sync(
    image_path: str,
    out_dir: Path,
    comfy_url: Optional[str] = None,
) -> Tuple[str, str, Path]:
    """Extract an OpenPose/DWPose skeleton image from `image_path` via local ComfyUI DWPreprocessor (< 1s).
    Returns (saved_ref_filename, comfy_input_filename, saved_path).
    """
    base_url = (comfy_url or COMFY_HTTP_URL).rstrip("/")
    _set_progress(
        "extracting_pose",
        1,
        5,
        "正在本地提取 OpenPose 骨架图（约 1 秒）...",
        "Extracting local OpenPose skeleton via ComfyUI...",
        reset_timer=True,
    )

    # 1. Upload source reference image to ComfyUI /upload/image
    p = Path(image_path)
    raw = p.read_bytes()
    ext = p.suffix.lower() or ".png"
    mime, _ = mimetypes.guess_type(str(p))
    if not mime or not mime.startswith("image/"):
        mime = "image/png"
    boundary = f"----ComfyVaultPoseSrc{uuid.uuid4().hex}"
    src_name = f"cv_posesrc_{uuid.uuid4().hex[:10]}{ext}"
    body = b"".join([
        f"--{boundary}\r\n".encode("utf-8"),
        f'Content-Disposition: form-data; name="image"; filename="{src_name}"\r\n'.encode("utf-8"),
        f"Content-Type: {mime}\r\n\r\n".encode("utf-8"),
        raw,
        b"\r\n",
        f"--{boundary}\r\n".encode("utf-8"),
        b'Content-Disposition: form-data; name="overwrite"\r\n\r\ntrue\r\n',
        f"--{boundary}--\r\n".encode("utf-8"),
    ])
    req = urllib.request.Request(
        f"{base_url}/upload/image",
        data=body,
        headers={"Content-Type": f"multipart/form-data; boundary={boundary}"},
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=20) as resp:
        up = json.loads(resp.read().decode("utf-8", errors="ignore"))
    uploaded_name = f"{up['subfolder']}/{up['name']}" if up.get("subfolder") else (up.get("name") or src_name)

    # 2. Submit minimal 3-node DWPreprocessor -> PreviewImage workflow (writes to temp/, never pollutes output/)
    wf = {
        "1": {
            "class_type": "LoadImage",
            "inputs": {"image": uploaded_name},
        },
        "2": {
            "class_type": "DWPreprocessor",
            "inputs": {
                "image": ["1", 0],
                "detect_hand": "enable",
                "detect_body": "enable",
                "detect_face": "enable",
                "resolution": 1024,
                "bbox_detector": "yolox_l.onnx",
                "pose_estimator": "dw-ll_ucoco_384.onnx",
                "scale_stick_for_xinsr_cn": "disable",
            },
        },
        "3": {
            "class_type": "PreviewImage",
            "inputs": {"images": ["2", 0]},
        },
    }
    queued = _http_json(
        f"{base_url}/prompt",
        {"prompt": wf, "client_id": f"cv-openpose-{uuid.uuid4().hex[:8]}"},
        timeout=20,
    )
    pid = queued.get("prompt_id")
    if not pid:
        raise RuntimeError(f"ComfyUI 未接受 OpenPose 提取任务: {queued}")

    # 3. Poll /history/{pid} until DWPreprocessor completes
    deadline = time.time() + 45.0
    img_info = None
    while time.time() < deadline:
        try:
            hist = _http_json(f"{base_url}/history/{pid}", timeout=10)
            entry = hist.get(pid) if isinstance(hist, dict) else None
            if entry:
                status = entry.get("status") or {}
                if status.get("status_str") == "error":
                    raise RuntimeError(f"DWPreprocessor 执行失败: {status.get('messages')}")
                outs = (entry.get("outputs") or {}).get("3") or {}
                imgs = outs.get("images") or []
                if imgs:
                    img_info = imgs[0]
                    break
        except RuntimeError:
            raise
        except Exception:
            pass
        time.sleep(0.35)

    if not img_info:
        raise TimeoutError("本地 DWPose 骨架提取超时，请确认 ComfyUI 正在运行且未卡住")

    # 4. Download extracted skeleton PNG from ComfyUI /view
    from urllib.parse import urlencode
    q = urlencode({
        "filename": img_info["filename"],
        "subfolder": img_info.get("subfolder") or "",
        "type": img_info.get("type") or "temp",
    })
    with urllib.request.urlopen(f"{base_url}/view?{q}", timeout=20) as resp:
        pose_bytes = resp.read()

    out_dir.mkdir(parents=True, exist_ok=True)
    saved_name = f"pose_{uuid.uuid4().hex[:12]}.png"
    saved_path = out_dir / saved_name
    saved_path.write_bytes(pose_bytes)

    # 5. Also upload extracted skeleton PNG to ComfyUI input/ so Krea2 ControlNet can use it immediately!
    b2 = f"----ComfyVaultPoseOut{uuid.uuid4().hex}"
    body2 = b"".join([
        f"--{b2}\r\n".encode("utf-8"),
        f'Content-Disposition: form-data; name="image"; filename="{saved_name}"\r\n'.encode("utf-8"),
        b"Content-Type: image/png\r\n\r\n",
        pose_bytes,
        b"\r\n",
        f"--{b2}\r\n".encode("utf-8"),
        b'Content-Disposition: form-data; name="overwrite"\r\n\r\ntrue\r\n',
        f"--{b2}--\r\n".encode("utf-8"),
    ])
    req2 = urllib.request.Request(
        f"{base_url}/upload/image",
        data=body2,
        headers={"Content-Type": f"multipart/form-data; boundary={b2}"},
        method="POST",
    )
    with urllib.request.urlopen(req2, timeout=20) as resp2:
        up2 = json.loads(resp2.read().decode("utf-8", errors="ignore"))
    comfy_pose_name = f"{up2['subfolder']}/{up2['name']}" if up2.get("subfolder") else (up2.get("name") or saved_name)
    return saved_name, comfy_pose_name, saved_path


def build_side_by_side_pose_composite(ref_image_path: str, pose_image_path: str, out_path: Path) -> str:
    """Stitch [Reference Photo | OpenPose Skeleton] side by side for single-image VLMs (e.g. local Qwen3-VL)."""
    from PIL import Image, ImageOps

    with Image.open(ref_image_path) as im1, Image.open(pose_image_path) as im2:
        im1 = ImageOps.exif_transpose(im1).convert("RGB")
        im2 = ImageOps.exif_transpose(im2).convert("RGB")
        target_h = min(768, max(384, im1.height))
        w1 = max(64, int(round(im1.width * (target_h / im1.height))))
        w2 = max(64, int(round(im2.width * (target_h / im2.height))))
        im1 = im1.resize((w1, target_h), Image.Resampling.LANCZOS)
        im2 = im2.resize((w2, target_h), Image.Resampling.LANCZOS)
        gap = 8
        canvas = Image.new("RGB", (w1 + gap + w2, target_h), (24, 24, 30))
        canvas.paste(im1, (0, 0))
        canvas.paste(im2, (w1 + gap, 0))
        out_path.parent.mkdir(parents=True, exist_ok=True)
        canvas.save(out_path, format="JPEG", quality=92)
    return str(out_path)


def convert_via_local_qwenvl_sync(
    instruction_text: str,
    image_path: Optional[str] = None,
) -> str:
    """Run local Qwen3-VL (ComfyUI-QwenVL-Mod) directly through ComfyUI API — 100% offline, zero cloud censorship."""
    total_steps = 4 if image_path else 3
    if not _browser_lock.acquire(timeout=5):
        raise RuntimeError("当前已有转换任务正在执行，请稍候完成后再试")

    try:
        _set_progress(
            "launching",
            1,
            total_steps,
            "正在连接本地 ComfyUI 并检查 Qwen3-VL 节点...",
            "Connecting to local ComfyUI & checking Qwen3-VL node...",
            reset_timer=True,
        )

        try:
            obj_info = _http_json(f"{COMFY_HTTP_URL}/object_info/AILab_QwenVL_Advanced", timeout=8)
        except Exception as e:
            raise RuntimeError(f"无法连接本地 ComfyUI（{COMFY_HTTP_URL}），请先启动 ComfyUI 后再使用本地 Qwen3-VL：{e}")

        node_meta = obj_info.get("AILab_QwenVL_Advanced") if isinstance(obj_info, dict) else None
        if not node_meta:
            raise RuntimeError("当前 ComfyUI 未加载 AILab_QwenVL_Advanced 节点，请确认已安装 ComfyUI-QwenVL-Mod")

        req_defs = (node_meta.get("input") or {}).get("required") or {}
        model_choices = (req_defs.get("model_name") or [[]])[0]
        if isinstance(model_choices, list) and "Qwen3-VL-4B-Instruct-Abliterated" in model_choices:
            chosen_model = "Qwen3-VL-4B-Instruct-Abliterated"
        elif isinstance(model_choices, list) and model_choices:
            chosen_model = model_choices[0]
        else:
            chosen_model = "Qwen3-VL-4B-Instruct-Abliterated"

        preset_choices = (req_defs.get("preset_prompt") or [[]])[0]
        chosen_preset = preset_choices[0] if isinstance(preset_choices, list) and preset_choices else "🖼️ Detailed Description"

        # Build minimal ComfyUI API graph
        graph: Dict[str, Any] = {}
        if image_path:
            _set_progress(
                "uploading_image",
                2,
                total_steps,
                "正在上传参考图到本地 ComfyUI...",
                "Uploading reference image to local ComfyUI...",
            )
            img_ref = _upload_image_to_comfy(image_path, max_side=672)
            graph["1"] = {
                "class_type": "LoadImage",
                "inputs": {"image": img_ref},
            }

        # Prefix with [PORTRAIT_STRICT_ANALYSIS] so AILab_QwenVL uses ONLY our exact instruction without appending preset_prompt!
        qwen_inputs: Dict[str, Any] = {
            "model_name": chosen_model,
            "attention_mode": "auto",
            "use_torch_compile": False,
            "device": "auto",
            "preset_prompt": chosen_preset,
            "custom_prompt": f"[PORTRAIT_STRICT_ANALYSIS]\n{instruction_text}",
            "max_tokens": 480,
            "temperature": 0.4,
            "top_p": 0.9,
            "num_beams": 1,
            "repetition_penalty": 1.05,
            "frame_count": 1,
            "keep_model_loaded": False,
            "seed": random.randint(2, 2_000_000_000),
            "keep_last_prompt": False,
        }
        if image_path:
            qwen_inputs["image"] = ["1", 0]

        graph["2"] = {
            "class_type": "AILab_QwenVL_Advanced",
            "inputs": qwen_inputs,
        }
        graph["3"] = {
            "class_type": "PreviewAny",
            "inputs": {"source": ["2", 0]},
        }

        _set_progress(
            "waiting_reply",
            total_steps - 1 if image_path else 2,
            total_steps,
            f"正在使用本地 {chosen_model} 看图反推（首次加载约 10~25 秒，完成后自动释放显存）..."
            if image_path
            else f"正在使用本地 {chosen_model} 生成结构化提示词...",
            f"Running local {chosen_model} inference (auto-unloads VRAM when done)...",
        )

        client_id = f"comfyvault_vlm_{uuid.uuid4().hex[:10]}"
        try:
            queued = _http_json(
                f"{COMFY_HTTP_URL}/prompt",
                payload={"prompt": graph, "client_id": client_id},
                timeout=15,
            )
        except urllib.error.HTTPError as he:
            detail = he.read().decode("utf-8", errors="ignore")[:300]
            raise RuntimeError(f"提交本地 Qwen3-VL 节点失败: {detail}")

        prompt_id = queued.get("prompt_id")
        if not prompt_id:
            raise RuntimeError(f"ComfyUI 未返回 prompt_id: {queued}")

        # Poll /history/{prompt_id} until finished
        deadline = time.time() + 240.0
        raw_text = ""
        while time.time() < deadline:
            try:
                hist = _http_json(f"{COMFY_HTTP_URL}/history/{prompt_id}", timeout=8)
                if isinstance(hist, dict) and prompt_id in hist:
                    entry = hist[prompt_id]
                    status = entry.get("status") or {}
                    if status.get("status_str") == "error":
                        msgs = status.get("messages") or []
                        raise RuntimeError(f"本地 Qwen3-VL 节点执行出错: {str(msgs)[:300]}")
                    outputs = entry.get("outputs") or {}
                    out3 = outputs.get("3") or {}
                    txt_val = out3.get("text")
                    if isinstance(txt_val, list) and txt_val:
                        raw_text = "\n".join(str(x) for x in txt_val if x is not None).strip()
                    elif isinstance(txt_val, str):
                        raw_text = txt_val.strip()
                    if raw_text or status.get("completed"):
                        break
            except RuntimeError:
                raise
            except Exception:
                pass
            time.sleep(0.6)

        if not raw_text:
            raise TimeoutError("等待本地 Qwen3-VL 推理超时，请检查 ComfyUI 控制台日志")

        _set_progress(
            "waiting_reply",
            total_steps,
            total_steps,
            "已完成本地反推，正在整理结构化提示词...",
            "Local inference finished, formatting prompt...",
        )
        # Strip any <think>...</think> reasoning block if present
        raw_text = re.sub(r"<think>.*?</think>", "", raw_text, flags=re.DOTALL).strip()
        return extract_marked_prompt(raw_text)
    finally:
        _set_progress("idle")
        _browser_lock.release()


def convert_via_web_llm_sync(
    provider: str,
    instruction_text: str,
    show_window: bool = False,
    image_path: Optional[str] = None,
    run_tag: Optional[str] = None,
    extra_image_path: Optional[str] = None,
) -> str:
    """Invoke Gemini or ChatGPT web UI using the persistent local browser profile.
    Optionally attaches a local reference image for visual reverse-prompting.
    """
    provider = (provider or "gemini").lower()
    if provider not in ("gemini", "chatgpt"):
        raise ValueError(f"不支持的引擎: {provider}")

    WEB_LLM_PROFILE_DIR.mkdir(parents=True, exist_ok=True)
    channel = _detect_browser_channel()
    label = "GEMINI" if provider == "gemini" else "CHATGPT"
    total_steps = 5 if image_path else 4

    # If a login window was open/lingering when the user starts converting, close it automatically so they are never stuck!
    if _login_window_active:
        _kill_profile_browsers()
        time.sleep(0.6)

    if not _browser_lock.acquire(timeout=5):
        raise RuntimeError("当前已有浏览器任务正在执行，请稍候完成或点击「重置浏览器并重试」")

    try:
        from playwright.sync_api import sync_playwright

        _set_progress(
            "launching",
            1,
            total_steps,
            f"正在启动本地独立浏览器（复用 {label} 登录态）...",
            f"Launching local browser (reusing {label} session)...",
            reset_timer=True,
        )

        # Ensure no stray background Edge process holds a lock on WEB_LLM_PROFILE_DIR
        _kill_profile_browsers()

        args = [
            "--disable-blink-features=AutomationControlled",
            "--no-first-run",
            "--no-default-browser-check",
            "--disable-background-mode",
            "--disable-features=msEdgeStartupBoost",
        ]
        if not show_window:
            # Keep window off-screen instead of --start-minimized so document.visibilityState stays 'visible'
            # (ChatGPT's new React UI skips rendering assistant responses when minimized!)
            args.append("--window-position=-2400,-2400")

        with sync_playwright() as p:
            launch_kwargs: Dict[str, Any] = {
                "user_data_dir": str(WEB_LLM_PROFILE_DIR),
                "headless": False,
                "viewport": {"width": 1280, "height": 860},
                "args": args,
            }
            if channel:
                launch_kwargs["channel"] = channel

            ctx = p.chromium.launch_persistent_context(**launch_kwargs)
            try:
                page = ctx.pages[0] if ctx.pages else ctx.new_page()

                sessions = _load_sessions()
                saved_sess = sessions.get(provider) or {}
                saved_url = str(saved_sess.get("url") or "").strip()
                saved_turns = int(saved_sess.get("turns") or 0)
                # NEVER reuse an old chat thread for image reverse-prompting — guarantees zero cross-image contamination!
                can_reuse = bool((not image_path) and saved_url and _is_valid_session_url(provider, saved_url) and saved_turns < MAX_TURNS_PER_SESSION)
                current_turns = saved_turns if can_reuse else 0

                if provider == "gemini":
                    home_url = "https://gemini.google.com/app"
                    target_url = saved_url if can_reuse else home_url
                    _set_progress(
                        "navigating",
                        2,
                        total_steps,
                        f"正在打开 Gemini 网页版（{'复用会话 #' + str(current_turns + 1) if can_reuse else '新建会话'}）...",
                        f"Opening Gemini Web ({'reusing chat #' + str(current_turns + 1) if can_reuse else 'new chat'})...",
                    )
                    page.goto(target_url, wait_until="domcontentloaded", timeout=30000)
                    time.sleep(2.2)
                    if "accounts.google.com" in (page.url or "").lower():
                        raise RuntimeError("Gemini 尚未登录，请先点击「检查/重新登录 GEMINI」完成一次登录")

                    editor_sel = 'div.ql-editor[contenteditable="true"], rich-textarea [contenteditable="true"], textarea'
                    if can_reuse:
                        # Verify reused conversation loaded properly & didn't hit length limit
                        reused_ok = True
                        try:
                            page.wait_for_selector(editor_sel, timeout=10000)
                        except Exception:
                            reused_ok = False
                        if not reused_ok or _page_shows_session_limit(page):
                            _clear_session("gemini")
                            current_turns = 0
                            page.goto(home_url, wait_until="domcontentloaded", timeout=30000)
                            time.sleep(2.0)

                    try:
                        page.wait_for_selector(editor_sel, timeout=18000)
                    except Exception:
                        raise RuntimeError("未检测到 Gemini 输入框（可能尚未登录或需人机验证），请先点击「检查/重新登录 GEMINI」检查")

                    reply_sel = "model-response message-content, .model-response-text, message-content"
                    prev_cnt = page.locator(reply_sel).count()
                    prev_marked = _collect_marked_blocks_from_page(page)
                    editor = page.locator(editor_sel).first
                    if image_path:
                        _set_progress(
                            "uploading_image",
                            3,
                            total_steps,
                            "正在向 Gemini 上传参考图与 OpenPose 骨架图..." if extra_image_path else "正在向 Gemini 上传参考图片...",
                            "Uploading reference & OpenPose skeleton to Gemini..." if extra_image_path else "Uploading reference image to Gemini...",
                        )
                        _attach_image_to_page(page, editor, image_path, "gemini")
                        if extra_image_path:
                            time.sleep(0.6)
                            _attach_image_to_page(page, editor, extra_image_path, "gemini")
                    _set_progress(
                        "sending",
                        4 if image_path else 3,
                        total_steps,
                        "正在向 Gemini 发送结构化反推指令..." if image_path else "正在向 Gemini 发送转换指令...",
                        "Sending reverse-prompt instruction to Gemini..." if image_path else "Sending prompt instruction to Gemini...",
                    )
                    _fill_and_send(
                        page,
                        editor,
                        instruction_text,
                        [
                            'button[aria-label*="Send"]',
                            'button[aria-label*="发送"]',
                            'button.send-button',
                        ],
                        has_image=bool(image_path),
                    )
                    _set_progress(
                        "waiting_reply",
                        total_steps,
                        total_steps,
                        "正在等待 Gemini 分析并返回结构化提示词...",
                        "Waiting for Gemini to analyze and return structured prompt...",
                    )
                    raw_reply = _wait_for_stable_reply(
                        page,
                        reply_sel,
                        prev_cnt,
                        stop_selectors=[
                            'button[aria-label*="Stop"]',
                            'button[aria-label*="停止"]',
                        ],
                        timeout_sec=150.0 if image_path else 110.0,
                        prev_marked_blocks=prev_marked,
                        run_tag=run_tag,
                    )
                    # Persist conversation URL only for text-only sessions (image reverse-prompting always starts fresh)
                    time.sleep(0.5)
                    final_url = page.url or ""
                    if (not image_path) and _is_valid_session_url("gemini", final_url):
                        _save_session("gemini", final_url, current_turns + 1)
                    return extract_marked_prompt(raw_reply, run_tag=run_tag)

                else:
                    # ChatGPT
                    home_url = "https://chatgpt.com/"
                    target_url = saved_url if can_reuse else home_url
                    _set_progress(
                        "navigating",
                        2,
                        total_steps,
                        f"正在打开 ChatGPT 网页版（{'复用会话 #' + str(current_turns + 1) if can_reuse else '新建会话'}）...",
                        f"Opening ChatGPT Web ({'reusing chat #' + str(current_turns + 1) if can_reuse else 'new chat'})...",
                    )
                    page.goto(target_url, wait_until="domcontentloaded", timeout=30000)
                    time.sleep(2.5)
                    url_low = (page.url or "").lower()
                    if "auth" in url_low or "login" in url_low:
                        raise RuntimeError("ChatGPT 尚未登录，请先点击「检查/重新登录 CHATGPT」完成一次登录")

                    editor_sel = '#prompt-textarea, div.ProseMirror[contenteditable="true"], div[contenteditable="true"][id="prompt-textarea"], textarea[name="prompt-textarea"]'
                    if can_reuse:
                        reused_ok = True
                        try:
                            page.wait_for_selector(editor_sel, timeout=10000)
                        except Exception:
                            reused_ok = False
                        if not reused_ok or _page_shows_session_limit(page):
                            _clear_session("chatgpt")
                            current_turns = 0
                            page.goto(home_url, wait_until="domcontentloaded", timeout=30000)
                            time.sleep(2.5)

                    try:
                        page.wait_for_selector(editor_sel, timeout=20000)
                    except Exception:
                        raise RuntimeError("未检测到 ChatGPT 输入框（可能尚未登录或触发了验证），请先点击「检查/重新登录 CHATGPT」检查")

                    reply_sel = '[data-dil-message-id], [data-message-author-role="assistant"], article[data-testid^="conversation-turn-"] .markdown, .agent-turn .markdown'
                    prev_cnt = page.locator(reply_sel).count()
                    prev_marked = _collect_marked_blocks_from_page(page)
                    editor = page.locator(editor_sel).first
                    if image_path:
                        _set_progress(
                            "uploading_image",
                            3,
                            total_steps,
                            "正在向 ChatGPT 上传参考图与 OpenPose 骨架图..." if extra_image_path else "正在向 ChatGPT 上传参考图片...",
                            "Uploading reference & OpenPose skeleton to ChatGPT..." if extra_image_path else "Uploading reference image to ChatGPT...",
                        )
                        _attach_image_to_page(page, editor, image_path, "chatgpt")
                        if extra_image_path:
                            time.sleep(0.6)
                            _attach_image_to_page(page, editor, extra_image_path, "chatgpt")
                    _set_progress(
                        "sending",
                        4 if image_path else 3,
                        total_steps,
                        "正在向 ChatGPT 发送结构化反推指令..." if image_path else "正在向 ChatGPT 发送转换指令...",
                        "Sending reverse-prompt instruction to ChatGPT..." if image_path else "Sending prompt instruction to ChatGPT...",
                    )
                    _fill_and_send(
                        page,
                        editor,
                        instruction_text,
                        [
                            'button[data-testid="send-button"]',
                            'button[aria-label*="Send"]',
                            'button[aria-label*="发送"]',
                        ],
                        has_image=bool(image_path),
                    )
                    _set_progress(
                        "waiting_reply",
                        total_steps,
                        total_steps,
                        "正在等待 ChatGPT 分析并返回结构化提示词...",
                        "Waiting for ChatGPT to analyze and return structured prompt...",
                    )
                    raw_reply = _wait_for_stable_reply(
                        page,
                        reply_sel,
                        prev_cnt,
                        stop_selectors=[
                            'button[data-testid="stop-button"]',
                            'button[aria-label*="Stop"]',
                            'button[aria-label*="停止"]',
                        ],
                        timeout_sec=150.0 if image_path else 110.0,
                        prev_marked_blocks=prev_marked,
                        run_tag=run_tag,
                    )
                    time.sleep(0.5)
                    final_url = page.url or ""
                    if (not image_path) and _is_valid_session_url("chatgpt", final_url):
                        _save_session("chatgpt", final_url, current_turns + 1)
                    return extract_marked_prompt(raw_reply, run_tag=run_tag)
            finally:
                try:
                    ctx.close()
                except Exception:
                    pass
    finally:
        _set_progress("idle")
        _browser_lock.release()
