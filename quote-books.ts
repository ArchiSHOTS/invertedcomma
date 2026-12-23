/**
 * Book picks for quote pages (Amazon.in affiliate links).
 *
 * booksForQuote() returns up to two books for a quote, in this order:
 *   1. BY_ID     — hand-picked books for the site's flagship quotes.
 *   2. The book the quote is from: a BY_AUTHOR title named in its source, or
 *                  the source itself when the quote's type is "book".
 *   3. BY_AUTHOR — for popular or much-visited authors: a well-known book by
 *                  or about them.
 * Quotes that match neither get no books, and the page shows no card.
 *
 * To add books: extend a list below. Titles are used as an Amazon.in search,
 * so write them the way the book is sold.
 */
import type { Quote, QuoteBook } from "./src/types.ts";
import { BOOK_COVERS } from "./book-covers.ts";

/** Amazon Associates India tracking ID. */
const AMAZON_IN_TAG = "wwwarchitec00-21";

const MAX_BOOKS = 2;

type BookQuote = Pick<Quote, "id" | "author" | "source" | "sourceType">;
type Kind = QuoteBook["kind"];
/** [title, author, kind]. */
type Entry = [title: string, author: string, kind: Kind];

const from = (title: string, author: string): Entry => [title, author, "source"];
const by = (title: string, author: string): Entry => [title, author, "by"];
const about = (title: string, author: string): Entry => [title, author, "about"];
const related = (title: string, author: string): Entry => [title, author, "related"];

// ── Flagship quotes ───────────────────────────────────────────────────────────
const BY_ID: Record<string, Entry[]> = {
  "phil-1": [from("Letters from a Stoic", "Seneca"), related("Meditations", "Marcus Aurelius")],
  "phil-2": [from("Meditations", "Marcus Aurelius"), related("The Obstacle Is the Way", "Ryan Holiday")],
  "phil-3": [from("Twilight of the Idols", "Friedrich Nietzsche"), related("Man's Search for Meaning", "Viktor Frankl")],
  "phil-4": [from("The Last Days of Socrates", "Plato")],
  "phil-5": [from("Existentialism Is a Humanism", "Jean-Paul Sartre"), by("Being and Nothingness", "Jean-Paul Sartre")],
  "arch-1": [about("Mies van der Rohe: A Critical Biography", "Franz Schulze")],
  "arch-2": [by("Kindergarten Chats and Other Writings", "Louis Sullivan"), related("The Death and Life of Great American Cities", "Jane Jacobs")],
  "arch-3": [about("Dieter Rams: As Little Design as Possible", "Sophie Lovell"), related("The Design of Everyday Things", "Don Norman")],
  "arch-4": [about("Steve Jobs", "Walter Isaacson"), related("Jony Ive: The Genius Behind Apple's Greatest Products", "Leander Kahney")],
  "arch-5": [by("An Eames Anthology", "Charles and Ray Eames")],
  "art-1": [related("Steal Like an Artist", "Austin Kleon"), related("Big Magic", "Elizabeth Gilbert")],
  "creat-1": [about("Einstein: His Life and Universe", "Walter Isaacson"), related("The Innovators", "Walter Isaacson")],
  "creat-2": [by("I Know Why the Caged Bird Sings", "Maya Angelou"), related("The Artist's Way", "Julia Cameron")],
  "creat-3": [related("Ways of Seeing", "John Berger")],
  "bus-1": [by("The Effective Executive", "Peter Drucker"), by("Innovation and Entrepreneurship", "Peter Drucker")],
  "bus-2": [by("Blitzscaling", "Reid Hoffman"), related("The Lean Startup", "Eric Ries")],
  "bus-3": [by("Source Code: My Beginnings", "Bill Gates"), related("Thinking in Bets", "Annie Duke")],
  "bus-4": [about("The Almanack of Naval Ravikant", "Eric Jorgenson"), related("Poor Charlie's Almanack", "Charlie Munger")],
  "bus-5": [related("Zero to One", "Peter Thiel"), related("The Hard Thing About Hard Things", "Ben Horowitz")],
  "lit-1": [by("A Moveable Feast", "Ernest Hemingway"), related("On Writing", "Stephen King")],
  "lit-2": [from("Lady Windermere's Fan", "Oscar Wilde"), by("The Picture of Dorian Gray", "Oscar Wilde")],
  "lit-3": [by("On the Good Life", "Cicero")],
  "lit-4": [about("Leonardo da Vinci", "Walter Isaacson"), by("Notebooks", "Leonardo da Vinci")],
  "sci-1": [about("Madame Curie: A Biography", "Eve Curie")],
  "sci-2": [from("Broca's Brain", "Carl Sagan"), by("The Demon-Haunted World", "Carl Sagan")],
  "sci-3": [about("Einstein: His Life and Universe", "Walter Isaacson"), by("Ideas and Opinions", "Albert Einstein")],
  "sci-4": [from("Profiles of the Future", "Arthur C. Clarke"), by("2001: A Space Odyssey", "Arthur C. Clarke")],
  "psych-1": [by("Man and His Symbols", "Carl Jung"), by("The Archetypes and the Collective Unconscious", "Carl Jung")],
  "psych-2": [by("Memories, Dreams, Reflections", "Carl Jung"), related("The Road Less Travelled", "M. Scott Peck")],
  "psych-3": [by("Plutarch's Lives", "Plutarch")],
  "hist-1": [from("The Life of Reason", "George Santayana"), related("The Lessons of History", "Will and Ariel Durant")],
  "hist-2": [by("The Second World War", "Winston Churchill")],
  "hist-3": [related("The Prince", "Niccolò Machiavelli"), related("On Tyranny", "Timothy Snyder")],
  "mot-1": [from("Tao Te Ching", "Lao Tzu")],
  "mot-2": [related("Mindset", "Carol Dweck"), related("Outliers", "Malcolm Gladwell")],
  "mot-3": [by("The Analects", "Confucius"), related("Grit", "Angela Duckworth")],
  "mot-4": [by("The Principles of Psychology", "William James"), related("Thinking, Fast and Slow", "Daniel Kahneman")],
  "lead-1": [from("Tao Te Ching", "Lao Tzu"), related("Turn the Ship Around!", "L. David Marquet")],
  "lead-2": [related("Leaders Eat Last", "Simon Sinek"), related("The Culture Code", "Daniel Coyle")],
  "nat-1": [by("My First Summer in the Sierra", "John Muir"), related("The Overstory", "Richard Powers")],
  "nat-2": [about("Einstein: His Life and Universe", "Walter Isaacson"), related("The Hidden Life of Trees", "Peter Wohlleben")],
  "math-1": [related("A Mathematician's Apology", "G. H. Hardy")],
  "math-2": [by("The Autobiography of Benjamin Franklin", "Benjamin Franklin"), by("Poor Richard's Almanack", "Benjamin Franklin")],
  "music-1": [from("Twilight of the Idols", "Friedrich Nietzsche"), by("The Birth of Tragedy", "Friedrich Nietzsche")],
  "music-2": [by("The Kreutzer Sonata", "Leo Tolstoy"), related("This Is Your Brain on Music", "Daniel Levitin")],
  "edu-1": [related("The Element", "Ken Robinson")],
  "edu-2": [related("Five Dialogues", "Plato"), related("The Socratic Method", "Ward Farnsworth")],
  "edu-3": [by("The Autobiography of Benjamin Franklin", "Benjamin Franklin"), related("Make It Stick", "Peter Brown")],
  "sport-1": [by("The Greatest: My Own Story", "Muhammad Ali"), related("The Inner Game of Tennis", "Timothy Gallwey")],
  "sport-2": [related("Relentless", "Tim Grover"), related("The Champion's Mind", "Jim Afremow")],
  "love-1": [from("The Four Loves", "C.S. Lewis"), related("Daring Greatly", "Brené Brown")],
  "love-2": [about("Audrey Hepburn, An Elegant Spirit", "Sean Hepburn Ferrer"), related("All About Love", "bell hooks")],
  "soc-1": [by("My Experiments with Truth", "Mahatma Gandhi"), by("Hind Swaraj", "Mahatma Gandhi")],
  "soc-2": [from("Letter from Birmingham Jail", "Martin Luther King Jr."), by("Stride Toward Freedom", "Martin Luther King Jr.")],
  "soc-3": [by("A Midwife's Tale", "Laurel Thatcher Ulrich"), related("Invisible Women", "Caroline Criado Perez")],
  "econ-1": [related("The Psychology of Money", "Morgan Housel"), related("The Little Book of Common Sense Investing", "John Bogle")],
  "econ-2": [from("Way of the Peaceful Warrior", "Dan Millman")],
  "health-1": [related("Why We Sleep", "Matthew Walker"), related("Lifespan", "David Sinclair")],
  "health-2": [related("Mindfulness in Plain English", "Bhante Gunaratana"), related("Full Catastrophe Living", "Jon Kabat-Zinn")],
  "innov-1": [about("Steve Jobs", "Walter Isaacson"), related("Creative Confidence", "Tom Kelley and David Kelley")],
  "innov-2": [by("Neuromancer", "William Gibson")],
  "innov-3": [about("Steve Jobs", "Walter Isaacson"), related("Originals", "Adam Grant")],
  "min-1": [related("Steal Like an Artist", "Austin Kleon"), related("Show Your Work", "Austin Kleon")],
  "min-2": [by("My Inventions", "Nikola Tesla"), about("Tesla: Man Out of Time", "Margaret Cheney")],
  "truth-1": [from("The Importance of Being Earnest", "Oscar Wilde"), by("The Picture of Dorian Gray", "Oscar Wilde")],
  "truth-2": [from("What Is Literature?", "Jean-Paul Sartre")],
  "humor-1": [related("Lateral Thinking", "Edward de Bono"), about("Einstein: His Life and Universe", "Walter Isaacson")],
  "humor-2": [about("Edison", "Edmund Morris"), related("Failing Forward", "John C. Maxwell")],

  // Films: only where there is a real book behind the film.
  "movie-1": [["Different Seasons", "Stephen King", "basis"]],
  "movie-3": [["Forrest Gump", "Winston Groom", "basis"]],
  "movie-6": [["The Help", "Kathryn Stockett", "basis"]],
  "movie-7": [["Gone with the Wind", "Margaret Mitchell", "basis"]],
  "movie-9": [["Dead Poets Society", "N. H. Kleinbaum", "related"]],
  "movie-10": [["Different Seasons", "Stephen King", "basis"]],
  "movie-12": [["Apollo 13", "Jim Lovell and Jeffrey Kluger", "basis"]],

  "speech-1": [by("Profiles in Courage", "John F. Kennedy")],
  "speech-2": [about("No Ordinary Time", "Doris Kearns Goodwin")],
  "speech-3": [by("The Autobiography of Martin Luther King, Jr.", "Martin Luther King Jr."), by("Strength to Love", "Martin Luther King Jr.")],
  "speech-4": [by("Profiles in Courage", "John F. Kennedy")],
  "speech-5": [by("Never Give In! Churchill's Speeches", "Winston Churchill")],
  "speech-6": [by("Living History", "Hillary Clinton")],
  "speech-7": [by("The Audacity of Hope", "Barack Obama"), by("A Promised Land", "Barack Obama")],
  "speech-8": [from("A Return to Love", "Marianne Williamson")],

  "book-1": [from("A Tale of Two Cities", "Charles Dickens")],
  "book-2": [from("Animal Farm", "George Orwell"), by("1984", "George Orwell")],
  "book-3": [from("The Fellowship of the Ring", "J.R.R. Tolkien"), by("The Hobbit", "J.R.R. Tolkien")],
  "book-4": [from("Harry Potter and the Philosopher's Stone", "J.K. Rowling")],
  "book-5": [from("The Great Gatsby", "F. Scott Fitzgerald")],
  "book-6": [from("A Dance with Dragons", "George R.R. Martin"), by("A Game of Thrones", "George R.R. Martin")],
  "book-7": [from("The Perks of Being a Wallflower", "Stephen Chbosky")],
  "book-8": [from("1984", "George Orwell"), by("Animal Farm", "George Orwell")],
  "book-9": [from("The Road Not Taken and Other Poems", "Robert Frost")],
  "book-10": [from("Walden", "Henry David Thoreau")],
  "book-11": [from("Pride and Prejudice", "Jane Austen")],
  "book-12": [from("The Myth of Sisyphus and Other Essays", "Albert Camus"), by("The Stranger", "Albert Camus")],
  "book-13": [from("Hamlet", "William Shakespeare")],
  "book-14": [from("Hamlet", "William Shakespeare")],
  "book-15": [from("Strength to Love", "Martin Luther King Jr."), by("The Autobiography of Martin Luther King, Jr.", "Martin Luther King Jr.")],

  "essay-1": [by("Self-Reliance and Other Essays", "Ralph Waldo Emerson")],
  "essay-2": [by("Collected Poems", "Dylan Thomas")],
  "essay-3": [from("Civil Disobedience", "Henry David Thoreau"), by("Walden", "Henry David Thoreau")],
  "essay-4": [from("Shooting an Elephant", "George Orwell"), by("1984", "George Orwell")],
  "essay-5": [from("Politics and the English Language", "George Orwell"), by("1984", "George Orwell")],
  "essay-6": [from("Self-Reliance and Other Essays", "Ralph Waldo Emerson")],
  "essay-7": [from("Leaves of Grass", "Walt Whitman")],

  "interview-1": [about("Elon Musk", "Walter Isaacson")],
  "interview-2": [from("So Good They Can't Ignore You", "Cal Newport"), by("Deep Work", "Cal Newport")],
  "interview-3": [about("Steve Jobs", "Walter Isaacson")],
  "interview-4": [by("Starting at Zero: His Own Story", "Jimi Hendrix")],
  "interview-5": [about("The Almanack of Naval Ravikant", "Eric Jorgenson")],
  "interview-6": [by("Tao of Jeet Kune Do", "Bruce Lee"), by("Striking Thoughts", "Bruce Lee")],
  "interview-7": [about("Steve Jobs", "Walter Isaacson")],
  "interview-8": [from("On Writing Well", "William Zinsser")],
  "interview-9": [by("Selected Stories", "Anton Chekhov")],
  "interview-10": [by("Letters from a Stoic", "Seneca")],
  "interview-11": [by("Candide", "Voltaire")],
  "interview-12": [by("The Analects", "Confucius")],
  "interview-14": [about("Einstein: His Life and Universe", "Walter Isaacson")],
  "interview-13": [by("In His Own Write", "John Lennon")],
  "interview-15": [by("The Communist Manifesto", "Karl Marx and Friedrich Engels")],

  "book-new-14": [by("The Fire Next Time", "James Baldwin")],
  "s-frida-kahlo-feet": [from("The Diary of Frida Kahlo", "Frida Kahlo"), about("Frida: A Biography of Frida Kahlo", "Hayden Herrera")],
  "movie-new-2": [["Fight Club", "Chuck Palahniuk", "basis"]],
  "movie-new-5": [related("Dead Poets Society", "N. H. Kleinbaum")],
  "movie-new-14": [["The Accidental Billionaires", "Ben Mezrich", "basis"]],
  "movie-new-16": [["No Country for Old Men", "Cormac McCarthy", "basis"]],
  "speech-new-2": [by("Profiles in Courage", "John F. Kennedy")],
  "poem-new-1": [from("Letters to a Young Poet", "Rainer Maria Rilke")],
  "poem-new-3": [from("The Sun and Her Flowers", "Rupi Kaur"), by("Milk and Honey", "Rupi Kaur")],
  "poem-new-4": [by("On Earth We're Briefly Gorgeous", "Ocean Vuong")],
  "poem-new-5": [from("Leaves of Grass", "Walt Whitman")],
  "poem-new-9": [from("Ariel", "Sylvia Plath"), by("The Bell Jar", "Sylvia Plath")],
  "poem-new-10": [from("The Hill We Climb", "Amanda Gorman")],
  "essay-new-3": [from("Notes of a Native Son", "James Baldwin")],
  "essay-new-4": [from("Against Interpretation", "Susan Sontag")],
  "essay-new-5": [from("This Is Water", "David Foster Wallace")],
  "speech-new-6": [from("This Is Water", "David Foster Wallace")],
  "essay-new-6": [from("Slouching Towards Bethlehem", "Joan Didion")],
  "essay-new-7": [from("Men Explain Things to Me", "Rebecca Solnit")],
  "essay-new-9": [from("The Writing Life", "Annie Dillard")],
  "essay-new-10": [from("Hunger: A Memoir of (My) Body", "Roxane Gay")],
  "interview-new-7": [from("Catching the Big Fish", "David Lynch")],
  "q_1783655025864": [from("The Power of Myth", "Joseph Campbell")],
};

// ── Popular authors ───────────────────────────────────────────────────────────
// First entry is the default pick. The rest are used when the quote's source
// names them.
const byAll = (author: string, ...titles: string[]): Entry[] => titles.map((t) => by(t, author));

const BY_AUTHOR: Record<string, Entry[]> = {
  "Albert Einstein": [about("Einstein: His Life and Universe", "Walter Isaacson"), ...byAll("Albert Einstein", "Ideas and Opinions", "The World As I See It")],
  "George Orwell": byAll("George Orwell", "1984", "Animal Farm", "Homage to Catalonia", "Down and Out in Paris and London", "The Road to Wigan Pier", "Burmese Days", "Why I Write"),
  "Winston Churchill": byAll("Winston Churchill", "Never Give In! Churchill's Speeches", "My Early Life", "The Second World War", "The World Crisis", "Painting as a Pastime"),
  "Oscar Wilde": byAll("Oscar Wilde", "The Picture of Dorian Gray", "The Importance of Being Earnest", "Lady Windermere's Fan", "De Profundis", "An Ideal Husband", "The Canterville Ghost"),
  "Henry David Thoreau": byAll("Henry David Thoreau", "Walden", "Civil Disobedience"),
  "Ralph Waldo Emerson": byAll("Ralph Waldo Emerson", "Self-Reliance and Other Essays"),
  "Marcus Aurelius": byAll("Marcus Aurelius", "Meditations"),
  "Ernest Hemingway": byAll("Ernest Hemingway", "The Old Man and the Sea", "A Farewell to Arms", "For Whom the Bell Tolls", "The Sun Also Rises", "A Moveable Feast", "Death in the Afternoon", "Green Hills of Africa"),
  "Leonardo da Vinci": [about("Leonardo da Vinci", "Walter Isaacson")],
  "Carl Sagan": byAll("Carl Sagan", "Cosmos", "The Demon-Haunted World", "Pale Blue Dot", "Contact", "Broca's Brain", "Billions and Billions", "The Dragons of Eden"),
  "Mahatma Gandhi": byAll("Mahatma Gandhi", "My Experiments with Truth", "Hind Swaraj"),
  "Mark Twain": byAll("Mark Twain", "Adventures of Huckleberry Finn", "The Adventures of Tom Sawyer", "The Innocents Abroad", "Life on the Mississippi", "Following the Equator", "A Connecticut Yankee in King Arthur's Court"),
  "Bertrand Russell": byAll("Bertrand Russell", "The Conquest of Happiness", "A History of Western Philosophy", "The Problems of Philosophy", "In Praise of Idleness", "Sceptical Essays", "Why I Am Not a Christian", "Mysticism and Logic", "The Problem of China"),
  "Seneca the Younger": byAll("Seneca", "Letters from a Stoic", "On the Shortness of Life"),
  "Seneca": byAll("Seneca", "Letters from a Stoic", "On the Shortness of Life"),
  "Martin Luther King Jr.": byAll("Martin Luther King Jr.", "The Autobiography of Martin Luther King, Jr.", "Strength to Love", "Why We Can't Wait", "Stride Toward Freedom"),
  "Theodore Roosevelt": [about("The Rise of Theodore Roosevelt", "Edmund Morris")],
  "Abraham Lincoln": [about("Team of Rivals", "Doris Kearns Goodwin")],
  "Leo Tolstoy": byAll("Leo Tolstoy", "Anna Karenina", "War and Peace", "The Death of Ivan Ilyich", "A Confession", "The Kingdom of God Is Within You", "What Is Art?"),
  "Richard Feynman": byAll("Richard Feynman", "Surely You're Joking, Mr. Feynman!", "The Pleasure of Finding Things Out", "The Character of Physical Law", "QED", "What Do You Care What Other People Think?"),
  "Voltaire": byAll("Voltaire", "Candide"),
  "Steve Jobs": [about("Steve Jobs", "Walter Isaacson")],
  "Jane Austen": byAll("Jane Austen", "Pride and Prejudice", "Emma", "Mansfield Park", "Northanger Abbey", "Persuasion", "Sense and Sensibility"),
  "Arthur Schopenhauer": byAll("Arthur Schopenhauer", "Essays and Aphorisms", "The World as Will and Representation"),
  "William Shakespeare": byAll("William Shakespeare", "The Complete Works of William Shakespeare", "Macbeth", "Hamlet", "King Lear", "Othello", "Romeo and Juliet", "Julius Caesar", "The Tempest"),
  "William James": byAll("William James", "The Varieties of Religious Experience", "Pragmatism", "The Principles of Psychology"),
  "Nelson Mandela": byAll("Nelson Mandela", "Long Walk to Freedom"),
  "Friedrich Nietzsche": byAll("Friedrich Nietzsche", "Thus Spoke Zarathustra", "Beyond Good and Evil", "Twilight of the Idols", "The Gay Science", "Ecce Homo", "The Birth of Tragedy"),
  "Fyodor Dostoevsky": byAll("Fyodor Dostoevsky", "Crime and Punishment", "The Brothers Karamazov", "The Idiot", "Notes from Underground", "White Nights"),
  "Carl Jung": byAll("Carl Jung", "Man and His Symbols", "Memories, Dreams, Reflections", "Modern Man in Search of a Soul", "Aion"),
  "Vincent van Gogh": byAll("Vincent van Gogh", "The Letters of Vincent van Gogh"),
  "Sigmund Freud": byAll("Sigmund Freud", "The Interpretation of Dreams", "Civilization and Its Discontents"),
  "Aristotle": byAll("Aristotle", "The Nicomachean Ethics", "Politics", "Poetics"),
  "Søren Kierkegaard": byAll("Søren Kierkegaard", "Fear and Trembling", "Either/Or", "The Sickness Unto Death"),
  "Confucius": byAll("Confucius", "The Analects"),
  "Virginia Woolf": byAll("Virginia Woolf", "A Room of One's Own", "Mrs Dalloway", "To the Lighthouse", "Orlando", "The Waves"),
  "Isaac Newton": [about("Isaac Newton", "James Gleick")],
  "Elon Musk": [about("Elon Musk", "Walter Isaacson")],
  "Swami Vivekananda": byAll("Swami Vivekananda", "Karma Yoga", "Raja Yoga"),
  "Terry Pratchett": byAll("Terry Pratchett", "Good Omens", "Guards! Guards!", "Small Gods", "Mort"),
  "Fernando Pessoa": byAll("Fernando Pessoa", "The Book of Disquiet"),
  "Byung-Chul Han": byAll("Byung-Chul Han", "The Burnout Society"),
  "Chinua Achebe": byAll("Chinua Achebe", "Things Fall Apart", "No Longer at Ease", "Arrow of God", "Anthills of the Savannah"),
  "Eckhart Tolle": byAll("Eckhart Tolle", "The Power of Now", "A New Earth"),
  "Ramana Maharshi": byAll("Ramana Maharshi", "Who Am I?"),
  "Franz Kafka": byAll("Franz Kafka", "The Metamorphosis", "The Trial", "The Castle", "Letters to Milena"),
  "Benjamin Franklin": byAll("Benjamin Franklin", "The Autobiography of Benjamin Franklin", "Poor Richard's Almanack"),
  "Malcolm X": byAll("Malcolm X", "The Autobiography of Malcolm X"),
  "Wole Soyinka": byAll("Wole Soyinka", "Death and the King's Horseman", "Aké: The Years of Childhood"),
  "Nikola Tesla": byAll("Nikola Tesla", "My Inventions"),
  "Tenzin Gyatso, 14th Dalai Lama": byAll("Dalai Lama", "The Art of Happiness"),
  "Charles Darwin": byAll("Charles Darwin", "On the Origin of Species", "The Voyage of the Beagle", "The Descent of Man"),
  "Alan Watts": byAll("Alan Watts", "The Wisdom of Insecurity", "The Way of Zen"),
  "Laozi": byAll("Lao Tzu", "Tao Te Ching"),
  "Lao Tzu": byAll("Lao Tzu", "Tao Te Ching"),
  "Thích Nhất Hạnh": byAll("Thich Nhat Hanh", "The Miracle of Mindfulness"),
  "Plato": byAll("Plato", "The Republic", "Symposium", "The Last Days of Socrates"),
  "Jiddu Krishnamurti": byAll("Jiddu Krishnamurti", "Freedom from the Known"),
  "Paramahansa Yogananda": byAll("Paramahansa Yogananda", "Autobiography of a Yogi"),
  "Arundhati Roy": byAll("Arundhati Roy", "The God of Small Things", "The Ministry of Utmost Happiness"),
  "Viktor Frankl": byAll("Viktor Frankl", "Man's Search for Meaning", "The Unheard Cry for Meaning"),
  "Alice Walker": byAll("Alice Walker", "The Color Purple"),
  "Carol Dweck": byAll("Carol Dweck", "Mindset"),
  "Pema Chödrön": byAll("Pema Chödrön", "When Things Fall Apart"),
  "Adam Grant": byAll("Adam Grant", "Think Again", "Originals", "Give and Take"),
  "Ngũgĩ wa Thiong'o": byAll("Ngugi wa Thiong'o", "Decolonising the Mind"),
  // From the Top Quotes list in /control (Dec 2026).
  "Toni Morrison": byAll("Toni Morrison", "Beloved", "The Bluest Eye", "The Source of Self-Regard"),
  "Buckminster Fuller": byAll("Buckminster Fuller", "Operating Manual for Spaceship Earth"),
  "Ursula K. Le Guin": byAll("Ursula K. Le Guin", "A Wizard of Earthsea", "The Left Hand of Darkness", "The Wave in the Mind"),
  "Octavia Butler": byAll("Octavia Butler", "Parable of the Sower", "Kindred", "Parable of the Talents"),
  "Annie Dillard": byAll("Annie Dillard", "Pilgrim at Tinker Creek", "The Writing Life"),
  "Edsger W. Dijkstra": byAll("Edsger W. Dijkstra", "A Discipline of Programming"),
  "Galileo Galilei": [by("Discoveries and Opinions of Galileo", "Galileo Galilei"), about("Galileo's Daughter", "Dava Sobel")],
  "Louise Bourgeois": byAll("Louise Bourgeois", "Destruction of the Father / Reconstruction of the Father"),
  "Kendrick Lamar": [about("The Butterfly Effect: How Kendrick Lamar Ignited the Soul of Black America", "Marcus J. Moore")],
  "Henry Ford": byAll("Henry Ford", "My Life and Work"),
  "Jean-Michel Basquiat": [about("Basquiat: A Quick Killing in Art", "Phoebe Hoban")],
  "Gautama Buddha": [related("The Dhammapada", "Eknath Easwaran")],
  "Gabriel García Márquez": byAll("Gabriel García Márquez", "One Hundred Years of Solitude", "Love in the Time of Cholera"),
  "Maya Angelou": byAll("Maya Angelou", "I Know Why the Caged Bird Sings"),
  "James Baldwin": byAll("James Baldwin", "The Fire Next Time", "Notes of a Native Son"),
  "Anthony Bourdain": byAll("Anthony Bourdain", "Kitchen Confidential", "No Reservations"),
  "Patti Smith": byAll("Patti Smith", "Just Kids"),
  "Paul Graham": byAll("Paul Graham", "Hackers and Painters"),
};

// ── Matching ──────────────────────────────────────────────────────────────────
const norm = (s: string) =>
  s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase()
    .replace(/['’]/g, "").replace(/[^a-z0-9]+/g, " ").trim();

const AUTHORS = new Map(Object.entries(BY_AUTHOR).map(([name, books]) => [norm(name), books]));
// Same person, spelled differently on some quotes.
AUTHORS.set(norm("Richard P. Feynman"), BY_AUTHOR["Richard Feynman"]);

// Sources like "Letter to…" or "As quoted in…" can mention a title without the
// quote being from that book. A real source also names its book early on;
// titles further in tend to be citations or commentary.
const NOT_THE_BOOK = /\b(letters?|quot(ed|ing)|reviews?|interview|speech|about|biography of|attributed|preface to)\b/i;
const NAMED_WITHIN = 60;

function namedInSource(books: Entry[], source: string | undefined): Entry | undefined {
  if (!source || NOT_THE_BOOK.test(source)) return undefined;
  const hay = ` ${norm(source)} `;
  let best: Entry | undefined;
  let bestAt = NAMED_WITHIN;
  for (const book of books) {
    if (book[2] !== "by") continue;
    const at = hay.indexOf(` ${norm(book[0])} `);
    if (at !== -1 && at < bestAt) { best = book; bestAt = at; }
  }
  return best;
}

// "book" is also the default type, so skip sources that clearly aren't a title.
const NOT_A_TITLE = /youtube|https?:|\bTED\b|\b(p|pp|ch|vol)\.|\bchapter\b/i;

function sourceAsBook(quote: BookQuote): Entry | undefined {
  const source = quote.source?.trim();
  if (quote.sourceType !== "book" || !source || source.length > 80) return undefined;
  if (NOT_THE_BOOK.test(source) || NOT_A_TITLE.test(source)) return undefined;
  return from(source, quote.author);
}

function amazonInUrl(title: string, author: string): string {
  const params = new URLSearchParams({ k: `${title} ${author}`, i: "stripbooks", tag: AMAZON_IN_TAG });
  return `https://www.amazon.in/s?${params}`;
}

/** Cover from Open Library, or undefined when we have none on file. */
function coverUrl(title: string, author: string): string | undefined {
  const id = BOOK_COVERS[`${title}|${author}`];
  return id ? `https://covers.openlibrary.org/b/id/${id}-M.jpg` : undefined;
}

function pick(quote: BookQuote): Entry[] {
  const flagship = BY_ID[quote.id];
  if (flagship) return flagship;

  const books = AUTHORS.get(norm(quote.author)) ?? [];
  const named = namedInSource(books, quote.source);
  const source = named ? from(named[0], named[1]) : sourceAsBook(quote);
  if (!source) return books.slice(0, 1);
  const other = books.find((b) => norm(b[0]) !== norm(source[0]));
  return [source, ...(other ? [other] : [])];
}

export function booksForQuote(quote: BookQuote): QuoteBook[] {
  return pick(quote).slice(0, MAX_BOOKS).map(([title, author, kind]) => ({
    title, author, kind, url: amazonInUrl(title, author), coverUrl: coverUrl(title, author),
  }));
}
