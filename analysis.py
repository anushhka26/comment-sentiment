"""Comment fetching and sentiment analysis, moved over from ytapp.py."""
import re
from collections import Counter
from urllib.parse import parse_qs, urlparse

import emoji
from googleapiclient.discovery import build
from googleapiclient.errors import HttpError
from sklearn.feature_extraction.text import ENGLISH_STOP_WORDS, TfidfVectorizer
from sklearn.linear_model import LogisticRegression
from sklearn.metrics import accuracy_score
from sklearn.model_selection import train_test_split
from sklearn.naive_bayes import MultinomialNB
from sklearn.pipeline import Pipeline
from sklearn.svm import LinearSVC
from vaderSentiment.vaderSentiment import SentimentIntensityAnalyzer

MAX_COMMENTS = 300
WORDS_SHOWN = 10
MIN_PER_CLASS = 5  # fewest comments a sentiment needs to be used in model training


class AnalysisError(Exception):
    """A problem the visitor should be told about."""

    def __init__(self, code, message, status):
        super().__init__(message)
        self.code = code
        self.message = message
        self.status = status


def extract_video_id(url):
    """Return the 11-character video ID from a YouTube URL (or bare ID), else None."""
    url = url.strip()
    if re.fullmatch(r'[\w-]{11}', url, re.ASCII):
        return url

    if '://' not in url:
        url = 'https://' + url
    try:
        parsed = urlparse(url)
        host = (parsed.hostname or '').lower()
    except ValueError:
        return None

    parts = [p for p in parsed.path.split('/') if p]
    candidate = ''

    if host in ('youtu.be', 'www.youtu.be'):
        candidate = parts[0] if parts else ''
    elif host in ('youtube.com', 'youtube-nocookie.com') or host.endswith(('.youtube.com', '.youtube-nocookie.com')):
        if len(parts) >= 2 and parts[0] in ('shorts', 'embed', 'live', 'v'):
            candidate = parts[1]
        else:
            candidate = parse_qs(parsed.query).get('v', [''])[0]

    return candidate if re.fullmatch(r'[\w-]{11}', candidate, re.ASCII) else None


def to_analysis_error(error):
    """Turn a YouTube API error into a readable one, without passing on raw API text."""
    details = error.error_details if isinstance(error.error_details, list) else []
    reasons = {d.get('reason') for d in details if isinstance(d, dict)}

    if 'commentsDisabled' in reasons:
        return AnalysisError('comments_disabled', "Comments are turned off for this video, "
                             "so there is nothing to analyze.", 422)
    if reasons & {'quotaExceeded', 'dailyLimitExceeded'}:
        return AnalysisError('quota_exceeded', "This site has used up its YouTube API quota for today. "
                             "It resets at midnight Pacific Time.", 503)
    if reasons & {'rateLimitExceeded', 'userRateLimitExceeded', 'RATE_LIMIT_EXCEEDED'}:
        return AnalysisError('rate_limited', "Too many requests to YouTube right now. "
                             "Wait a minute and try again.", 503)
    if 'videoNotFound' in reasons:
        return video_unavailable()
    if reasons & {'API_KEY_INVALID', 'keyInvalid', 'accessNotConfigured', 'SERVICE_DISABLED'} \
            or 'api key' in str(error.reason).lower():
        return AnalysisError('bad_key', "YouTube rejected this site's API key. Check the key in .env, and "
                             "that YouTube Data API v3 is enabled for it.", 500)
    return AnalysisError('youtube_error', "YouTube returned an unexpected error. Try again in a moment.", 502)


def video_unavailable():
    # With an API key, YouTube gives the same empty answer for all of these cases.
    return AnalysisError('video_unavailable', "This video isn't available. It may be private, "
                         "deleted, or the link may be wrong.", 404)


def video_details(item):
    snippet, stats = item['snippet'], item.get('statistics', {})
    thumbs = snippet.get('thumbnails', {})
    thumb = next((thumbs[s]['url'] for s in ('maxres', 'medium', 'standard', 'high', 'default') if s in thumbs), None)

    def stat(name):  # missing when the uploader hides it
        return int(stats[name]) if name in stats else None

    return {
        'id': item['id'],
        'title': snippet['title'],
        'channel': snippet['channelTitle'],
        'published': snippet['publishedAt'],
        'thumbnail': thumb,
        'views': stat('viewCount'),
        'likes': stat('likeCount'),
        'comments': stat('commentCount'),
    }


def fetch_video(video_id, api_key):
    """Return the video's details and up to MAX_COMMENTS top-level comments."""
    youtube = build('youtube', 'v3', developerKey=api_key)

    video_response = youtube.videos().list(
        part='snippet,statistics',
        id=video_id
    ).execute()

    if not video_response.get('items'):
        raise video_unavailable()

    item = video_response['items'][0]
    uploader_channel_id = item['snippet']['channelId']

    comments = []
    nextPageToken = None

    while len(comments) < MAX_COMMENTS:
        request = youtube.commentThreads().list(
            part='snippet',
            videoId=video_id,
            maxResults=100,
            textFormat='plainText',
            pageToken=nextPageToken
        )
        response = request.execute()

        for thread in response['items']:
            comment = thread['snippet']['topLevelComment']['snippet']
            # authorChannelId is missing when the commenter's account was deleted
            author_id = comment.get('authorChannelId', {}).get('value')
            if author_id != uploader_channel_id:
                comments.append({
                    'text': comment['textDisplay'],
                    'likes': comment.get('likeCount', 0),
                    'published': comment['publishedAt'],
                })

        nextPageToken = response.get('nextPageToken')
        if not nextPageToken:
            break

    return video_details(item), comments[:MAX_COMMENTS]


def is_mostly_latin(text):
    """VADER only knows English, so skip text mostly written in other scripts."""
    letters = [c for c in text if c.isalpha()]
    if not letters:
        return True
    latin = sum(c < '\u0250' for c in letters)
    return latin / len(letters) >= 0.5


def clean_comments(comments):
    hyperlink_pattern = re.compile(r'http[s]?://\S+')
    threshold_ratio = 0.65

    cleaned = []

    for text in comments:
        text = text.lower().strip()
        emojis = emoji.emoji_count(text)
        text_chars = len(re.sub(r'\s', '', text))

        if any(char.isalnum() for char in text) and not hyperlink_pattern.search(text) and is_mostly_latin(text):
            if emojis == 0 or (text_chars / (text_chars + emojis)) > threshold_ratio:
                cleaned.append(text)

    return cleaned


def sentiment_label(score):
    if score > 0.05:
        return 'positive'
    if score < -0.05:
        return 'negative'
    return 'neutral'


def score_comments(comments):
    """Return the usable comments, each with its VADER score and sentiment."""
    analyzer = SentimentIntensityAnalyzer()
    scored = []
    for comment in comments:
        for cleaned in clean_comments([comment['text']]):
            score = analyzer.polarity_scores(cleaned)['compound']
            scored.append({**comment, 'cleaned': cleaned, 'score': score, 'sentiment': sentiment_label(score)})
    return scored


def common_words(scored):
    """For each sentiment, the words used in the most comments and which comments use them."""
    uses = {'all': {}, 'positive': {}, 'neutral': {}, 'negative': {}}
    for i, comment in enumerate(scored):
        text = comment['cleaned'].replace('\u2019', "'")
        for word in sorted(set(re.findall(r"[^\W\d_]+(?:'[^\W\d_]+)?", text))):
            # "it's" and "don't" are filler words too, so check the part before the apostrophe
            if len(word) < 3 or word.split("'")[0] in ENGLISH_STOP_WORDS or word.endswith("n't"):
                continue
            uses['all'].setdefault(word, []).append(i)
            uses[comment['sentiment']].setdefault(word, []).append(i)

    return {
        name: [{'word': w, 'comments': ids}
               for w, ids in sorted(words.items(), key=lambda x: -len(x[1]))[:WORDS_SHOWN] if len(ids) > 1]
        for name, words in uses.items()
    }


def train_models(comments, labels):
    """Compare models on VADER's labels. Returns None if there is too little data."""
    counts = Counter(labels)
    data = [(c, l) for c, l in zip(comments, labels) if counts[l] >= MIN_PER_CLASS]
    if len({l for _, l in data}) < 2:
        return None
    comments, labels = zip(*data)

    X_train, X_test, y_train, y_test = train_test_split(
        comments, labels, test_size=0.2, random_state=42, stratify=labels
    )

    models = {
        "Logistic Regression": Pipeline([("tfidf", TfidfVectorizer()), ("clf", LogisticRegression(max_iter=1000))]),
        "Naive Bayes": Pipeline([("tfidf", TfidfVectorizer()), ("clf", MultinomialNB())]),
        "Linear SVM": Pipeline([("tfidf", TfidfVectorizer()), ("clf", LinearSVC())]),
    }

    results = []

    for name, model in models.items():
        model.fit(X_train, y_train)
        pred = model.predict(X_test)

        acc = accuracy_score(y_test, pred)

        results.append({
            "model": name,
            "accuracy": round(float(acc), 4)
        })

    return sorted(results, key=lambda r: r['accuracy'], reverse=True)


def analyze_video(video_id, api_key):
    """Run the full analysis. Raises AnalysisError with a readable message on failure."""
    try:
        video, comments = fetch_video(video_id, api_key)
    except HttpError as e:
        raise to_analysis_error(e) from None
    except OSError:
        raise AnalysisError('offline', "The server couldn't reach YouTube. "
                            "Check its internet connection.", 502) from None

    scored = score_comments(comments)
    groups = {name: [c['cleaned'] for c in scored if c['sentiment'] == name]
              for name in ('positive', 'negative', 'neutral')}
    counts = {name: len(texts) for name, texts in groups.items()}

    texts = [text for group in groups.values() for text in group]
    labels = [name for name, n in counts.items() for _ in range(n)]

    return {
        'video': video,
        'fetched': len(comments),
        'usable': len(scored),
        'sentiment': counts,
        'models': train_models(texts, labels),
        'left_out': [name for name, n in counts.items() if n < MIN_PER_CLASS],
        'min_per_class': MIN_PER_CLASS,
        'words': common_words(scored),
        'comments': [{k: c[k] for k in ('text', 'likes', 'published', 'score', 'sentiment')} for c in scored],
    }
