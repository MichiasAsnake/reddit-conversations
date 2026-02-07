interface RedditThread {
  thread_title: string;
  subreddit: string;
  url: string;
  author: string;
  score: number;
  selftext: string;
  comments: RedditComment[];
}

interface RedditComment {
  username: string;
  upvotes: number;
  text: string;
}

interface RedditPost {
  data: {
    title: string;
    subreddit_name_prefixed: string;
    permalink: string;
    id: string;
    ups: number;
    selftext?: string;
    subreddit: string;
    score: number;
    author?: string;
    num_comments?: number;
    created_utc?: number;
  };
  comments?: RedditComment[];
}

interface RedditCommentData {
  data: {
    author: string;
    ups: number;
    body: string;
    replies?: {
      data: {
        children: RedditCommentData[];
      };
    };
  };
}

let cachedAccessToken: { token: string; expiresAt: number } | null = null;

async function getRedditAccessToken(): Promise<string> {
  // Return cached token if still valid
  if (cachedAccessToken && Date.now() < cachedAccessToken.expiresAt) {
    return cachedAccessToken.token;
  }

  const clientId = process.env.REDDIT_CLIENT_ID;
  const clientSecret = process.env.REDDIT_CLIENT_SECRET;
  
  if (!clientId || !clientSecret) {
    throw new Error('Reddit API credentials not configured');
  }

  const auth = Buffer.from(`${clientId}:${clientSecret}`).toString('base64');
  
  const response = await fetch('https://www.reddit.com/api/v1/access_token', {
    method: 'POST',
    headers: {
      'Authorization': `Basic ${auth}`,
      'Content-Type': 'application/x-www-form-urlencoded',
      'User-Agent': 'RedditChatAssistant/1.0.0',
    },
    body: 'grant_type=client_credentials'
  });

  if (!response.ok) {
    throw new Error(`Failed to get access token: ${response.status}`);
  }

  const data = await response.json();
  
  // Cache token (expires in ~1 hour, we'll refresh at 50 minutes)
  cachedAccessToken = {
    token: data.access_token,
    expiresAt: Date.now() + (50 * 60 * 1000)
  };
  
  return data.access_token;
}

/**
 * Expand query into multiple search variations for better coverage
 */
function expandQuery(query: string): string[] {
  const queries = [query];
  
  // Add "reddit" suffix variation for better results
  if (!query.toLowerCase().includes('reddit')) {
    queries.push(`${query} reddit`);
  }
  
  // Remove common filler words for focused search
  const simplified = query
    .replace(/\b(what|how|why|best|good|is|are|the|a|an|should|can|do|does)\b/gi, '')
    .trim()
    .replace(/\s+/g, ' ');
  
  if (simplified.length > 3 && simplified !== query) {
    queries.push(simplified);
  }
  
  return queries;
}

/**
 * Score a post based on multiple relevance factors
 */
function scorePost(post: RedditPost, query: string): number {
  const title = post.data.title?.toLowerCase() || '';
  const selftext = post.data.selftext?.toLowerCase() || '';
  const queryLower = query.toLowerCase();
  const queryWords = queryLower.split(/\s+/).filter(w => w.length > 2);
  
  let score = 0;
  
  // Base engagement score (logarithmic to not over-weight viral posts)
  score += Math.log10(Math.max(post.data.score, 1)) * 5;
  score += Math.log10(Math.max(post.data.num_comments || 1, 1)) * 3;
  
  // Title match scoring (heavily weighted)
  const titleMatchCount = queryWords.filter(word => title.includes(word)).length;
  score += (titleMatchCount / queryWords.length) * 50;
  
  // Exact phrase match in title (bonus)
  if (title.includes(queryLower)) {
    score += 30;
  }
  
  // Selftext match scoring
  const selftextMatchCount = queryWords.filter(word => selftext.includes(word)).length;
  score += (selftextMatchCount / queryWords.length) * 20;
  
  // Recency bonus (posts from last 2 years get bonus)
  const postAge = Date.now() / 1000 - (post.data.created_utc || 0);
  const twoYearsInSeconds = 2 * 365 * 24 * 60 * 60;
  if (postAge < twoYearsInSeconds) {
    score += 10 * (1 - postAge / twoYearsInSeconds);
  }
  
  // Subreddit relevance (popular discussion subreddits get slight bonus)
  const discussionSubreddits = ['askreddit', 'explainlikeimfive', 'nostupidquestions', 'outoftheloop', 'changemyview', 'unpopularopinion'];
  if (discussionSubreddits.includes(post.data.subreddit?.toLowerCase())) {
    score += 5;
  }
  
  return score;
}

/**
 * Semantic reranking with GPT-4o-mini (faster and cheaper than 3.5-turbo, often smarter)
 */
async function rerankWithOpenAI(query: string, posts: RedditPost[]): Promise<RedditThread[]> {
  const openaiApiKey = process.env.OPENAI_API_KEY;
  if (!openaiApiKey) {
    throw new Error('OpenAI API key not configured');
  }

  // Pre-score posts with our heuristic
  const scoredPosts = posts.map(post => ({
    post,
    heuristicScore: scorePost(post, query)
  }));
  
  // Sort by heuristic score and take top 12 for AI reranking
  scoredPosts.sort((a, b) => b.heuristicScore - a.heuristicScore);
  const topPosts = scoredPosts.slice(0, 12);

  const candidates = topPosts.map((item, index) => {
    const post = item.post;
    // Include more selftext for better context (500 chars instead of 200)
    const selftext = post.data.selftext || '';
    const snippet = selftext.length > 500 
      ? selftext.substring(0, 500) + '...' 
      : selftext || 'No description';
    
    // Include top comment preview if available
    const topComment = post.comments?.[0]?.text?.substring(0, 150) || '';
    
    return {
      index,
      title: post.data.title,
      snippet,
      topComment,
      subreddit: post.data.subreddit,
      permalink: post.data.permalink,
      author: post.data.author || 'unknown',
      score: post.data.score || post.data.ups || 0,
      numComments: post.data.num_comments || 0,
      comments: post.comments || []
    };
  });

  const prompt = `You are an expert at finding the most relevant Reddit discussions for a user's question.

USER QUERY: "${query}"

Below are Reddit posts. Your job is to identify which posts would best answer the user's question or provide the most valuable discussion.

Consider:
- How directly the post addresses the user's query
- Quality of discussion (upvotes, comment count)  
- Specificity and depth of content
- Recency and relevance

Posts:
${candidates.map((c, i) => 
`[${i}] r/${c.subreddit} (${c.score} upvotes, ${c.numComments} comments)
Title: ${c.title}
Content: ${c.snippet}
${c.topComment ? `Top comment preview: ${c.topComment}` : ''}
`).join('\n---\n')}

Return ONLY a JSON array of the indices of the 5 most relevant posts, ordered by relevance.
Example: [3, 0, 7, 2, 5]`;

  try {
    const response = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${openaiApiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: 'gpt-4o-mini',
        messages: [{ role: 'user', content: prompt }],
        temperature: 0.1,
        max_tokens: 50,
      }),
    });

    if (!response.ok) {
      throw new Error(`OpenAI API error: ${response.status}`);
    }

    const data = await response.json();
    const rerankedText = data.choices[0].message.content.trim();
    
    // Parse the response - handle various formats
    const cleanedText = rerankedText.replace(/```json\n?|\n?```/g, '').trim();
    const indices = JSON.parse(cleanedText);
    
    if (!Array.isArray(indices)) {
      throw new Error('Invalid response format');
    }
    
    return indices.slice(0, 5)
      .map((index: number) => {
        const candidate = candidates[index];
        if (!candidate) return null;
        
        return {
          thread_title: candidate.title,
          subreddit: `r/${candidate.subreddit}`,
          url: `https://reddit.com${candidate.permalink}`,
          author: candidate.author,
          score: candidate.score,
          selftext: candidate.snippet,
          comments: candidate.comments
        };
      })
      .filter((thread): thread is RedditThread => thread !== null);
      
  } catch (error) {
    console.error('AI reranking failed, using heuristic ranking:', error);
    
    // Fallback to heuristic ranking
    return topPosts.slice(0, 5).map(item => {
      const post = item.post;
      const candidate = candidates.find(c => c.permalink === post.data.permalink);
      return {
        thread_title: post.data.title,
        subreddit: `r/${post.data.subreddit}`,
        url: `https://reddit.com${post.data.permalink}`,
        author: post.data.author || 'unknown',
        score: post.data.score || 0,
        selftext: post.data.selftext?.substring(0, 500) || '',
        comments: candidate?.comments || []
      };
    });
  }
}

export async function fetchRelevantRedditPosts(query: string): Promise<RedditThread[]> {
  try {
    console.log(`Searching Reddit for: "${query}"`);
    
    const accessToken = await getRedditAccessToken();
    const queryVariations = expandQuery(query);
    
    // Search with multiple query variations
    const allPosts: RedditPost[] = [];
    const seenIds = new Set<string>();
    
    for (const q of queryVariations) {
      const searchUrl = `https://oauth.reddit.com/search?q=${encodeURIComponent(q)}&sort=relevance&t=all&limit=25&type=link`;
      
      try {
        const searchResponse = await fetch(searchUrl, {
          headers: {
            'Authorization': `Bearer ${accessToken}`,
            'User-Agent': 'RedditChatAssistant/1.0.0',
            'Accept': 'application/json',
          }
        });

        if (searchResponse.ok) {
          const searchData = await searchResponse.json();
          const posts: RedditPost[] = searchData.data?.children || [];
          
          // Deduplicate
          for (const post of posts) {
            if (!seenIds.has(post.data.id)) {
              seenIds.add(post.data.id);
              allPosts.push(post);
            }
          }
        }
      } catch (e) {
        console.error(`Search failed for variation "${q}":`, e);
      }
    }
    
    if (allPosts.length === 0) {
      console.log('No posts found');
      return [];
    }

    console.log(`Found ${allPosts.length} unique posts, fetching comments...`);

    // Pre-score to only fetch comments for top candidates
    const prescoredPosts = allPosts
      .map(post => ({ post, score: scorePost(post, query) }))
      .sort((a, b) => b.score - a.score)
      .slice(0, 15);

    // Fetch comments in parallel with concurrency limit
    const postsWithComments = await Promise.all(
      prescoredPosts.map(async ({ post }) => {
        try {
          const commentsUrl = `https://oauth.reddit.com${post.data.permalink}?limit=8&depth=1`;
          const commentsResponse = await fetch(commentsUrl, {
            headers: {
              'Authorization': `Bearer ${accessToken}`,
              'User-Agent': 'RedditChatAssistant/1.0.0',
              'Accept': 'application/json',
            }
          });

          let comments: RedditComment[] = [];
          if (commentsResponse.ok) {
            const commentsData = await commentsResponse.json();
            if (Array.isArray(commentsData) && commentsData.length > 1) {
              const commentsList = commentsData[1].data.children;
              comments = commentsList
                .filter((comment: RedditCommentData) => 
                  comment.data && 
                  comment.data.author && 
                  comment.data.author !== '[deleted]' &&
                  comment.data.author !== 'AutoModerator' &&
                  comment.data.body &&
                  comment.data.body !== '[deleted]' &&
                  comment.data.body !== '[removed]'
                )
                .slice(0, 5)
                .map((comment: RedditCommentData) => ({
                  username: `u/${comment.data.author}`,
                  upvotes: comment.data.ups || 0,
                  text: comment.data.body.length > 400 
                    ? comment.data.body.substring(0, 400) + '...'
                    : comment.data.body
                }));
            }
          }

          return { ...post, comments };
        } catch (error) {
          console.error(`Error fetching comments for ${post.data.id}:`, error);
          return { ...post, comments: [] };
        }
      })
    );

    console.log('Reranking with AI...');
    const rerankedPosts = await rerankWithOpenAI(query, postsWithComments);
    
    console.log(`Returning ${rerankedPosts.length} relevant posts`);
    return rerankedPosts;

  } catch (error) {
    console.error('Error fetching Reddit posts:', error);
    throw new Error('Failed to fetch Reddit posts');
  }
}

export async function fetchReddit(query: string): Promise<RedditThread[]> {
  return fetchRelevantRedditPosts(query);
}
