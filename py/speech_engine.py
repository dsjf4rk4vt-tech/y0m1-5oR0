"""
問題読み上げのための計算・実際の発話処理。

このファイルはTkinter(画面表示)のウィジェットには一切触れない。
「テキストを組み立てる」「速度を逆算する」「実際にOSへ発話を依頼する」という
計算・外部呼び出しだけを行う。ボタンの有効/無効やステータスバーの更新といった
画面側の処理はmain.py側で行う。

数値の読み(ひらがな化)と拍数の数え方は number_reading.py が行う。
"""

import math
import sys
import subprocess
import re
import time

import number_reading

#macOSかどうか(読み上げ方式の切り替えに使う)
IS_MACOS=(sys.platform=="darwin")

try:
    import pyttsx3
except ImportError:
    pyttsx3=None


#==============================
# 読み上げ文言の組み立て
#==============================

#各項の後ろに付ける言葉。「では」を仮名にすると「でha」と読まれることがあるため、
#定型句は漢字のままにして、数値の部分だけをひらがなにする。
SUFFIX_MIDDLE="円なり"
SUFFIX_LAST="円では"

#数字の読ませ方
STYLE_DIGITS="digits"   #すべてアラビア数字のまま渡す
STYLE_AUTO="auto"       #ふだんは数字のまま、桁数の多い数だけひらがなにする
STYLE_MIXED="mixed"     #ふだんは数字のまま、桁数の多い数は上の位だけひらがなにする
STYLE_KANA="kana"       #すべてひらがなにする

#読み上げエンジンは、桁数の多い数を位取りで読まず「いち、に、さん…」と一桁ずつ読むことがある。
#この桁数以上の数は、エンジンが一桁ずつ読むものとして扱う
#(STYLE_AUTOでは全体を、STYLE_MIXEDでは上の位だけをひらがなにする)。
#境目はエンジンや音声によって違うため、設定で変えられる(reading_check.pyで確かめられる)。
DEFAULT_KANA_FROM_DIGITS=16


class ReadingOptions:
    """数字の読ませ方の設定(読ませ方と、一桁ずつ読まれ始める桁数)をまとめたもの。"""

    def __init__(self,style=STYLE_MIXED,kana_from_digits=DEFAULT_KANA_FROM_DIGITS):
        self.style=style
        self.kana_from_digits=kana_from_digits

    def uses_kana_for(self,amount):
        """この数をひらがなにして渡すか"""
        if self.style==STYLE_KANA:
            return True
        if self.style in (STYLE_AUTO,STYLE_MIXED):
            return len(str(amount))>=self.kana_from_digits
        return False


def format_amount(amount,options):
    """読み上げる金額の部分を作る。optionsの読ませ方に従って、ひらがなかアラビア数字にする。
    ひらがなにできない大きさの数(読みの単位を超える数)は、数字のまま返す。"""
    if not options.uses_kana_for(amount):
        return str(amount)
    try:
        if options.style==STYLE_MIXED:
            #エンジンが位取りで読める桁数(境目の1つ手前)までは、数字のまま残す
            return number_reading.to_kana_and_digits(amount,options.kana_from_digits-1)
        return number_reading.to_kana(amount,before_yen=True)
    except ValueError:
        return str(amount)


def count_phrase_morae(phrase,options):
    """フレーズの拍数。数字のまま渡した数のうち、エンジンが一桁ずつ読む桁数のものは、
    一桁ずつ読む前提で数える(位取りで数えると、見積もりが大きく外れるため)。"""
    return number_reading.count_morae(phrase,spelled_from_digits=options.kana_from_digits)


def build_reading_parts(problem,options=None):
    """1問ぶんのterms(区切り線・合計を含む)から、読み上げるフレーズのリストを作る。
    先頭は「願いましては」、以降は各項の「◯◯円なり」等のフレーズ。
    区切り線と合計(末尾2要素)は読まない。

    数値は、options(ReadingOptions)の読ませ方に従って、アラビア数字のまま
    またはひらがな(例: ななひゃくにじゅうよんまん円なり)にして渡す。

    符号(足し算/引き算)が切り替わった項の先頭にだけ、
    「ひいては」(引き算に切り替わったとき)・「加えて」(足し算に戻ったとき)を付ける。
    同じ符号が連続する間は付けない(例: 引き算が2口続く場合、1口目だけ「ひいては」)。
    """
    if options is None:
        options=ReadingOptions()
    numbers=[t for t in problem if isinstance(t,int)][:-1]

    parts=["願いましては"]
    #「願いましては」の直後は、暗黙的に足し算から始まる扱いにする
    #(先頭がいきなり引き算の場合は、1口目に「ひいては」が付く)
    prev_sign="positive"

    for i,n in enumerate(numbers):
        is_last=(i==len(numbers)-1)
        current_sign="negative" if n<0 else "positive"

        prefix=""
        if current_sign!=prev_sign:
            prefix="ひいては" if current_sign=="negative" else "加えて"
        prev_sign=current_sign

        amount_text=format_amount(abs(n),options)
        suffix=SUFFIX_LAST if is_last else SUFFIX_MIDDLE
        parts.append(f"{prefix}{amount_text}{suffix}")

    return parts


#==============================
# 速度の自動計算・キャリブレーション
#==============================
#「間」は画面側(main.py)のスピンボックスで指定された秒数をそのまま使う。
#発話速度(WPM)は、目標秒数・拍数・これまでの実測から逆算する。
#
#1フレーズの発話時間を、次の一次関数で見積もる。
#    秒数 = 固定分 + 1拍あたりの秒数 × 拍数 × (BASE_RATE ÷ 発話速度)
#    固定分        : sayの起動、前後の無音など、フレーズの長さに関係なく毎回かかる時間。
#                    発話速度を変えても変わらない
#    1拍あたりの秒数: BASE_RATE(WPM)で話したときの値。発話速度に反比例して伸び縮みする
#
#比例だけ(固定分なし)で見積もると、固定分が「1拍あたり」に混ざってしまう。
#同じ桁数条件なら合うが、桁数を変えると短いフレーズほど見積もりが外れる。
#実測(Kyoko、reading_check.py)では、固定分 約0.55〜0.6秒、1拍 約0.126秒(200WPM)で、
#桁数条件を変えた直後の誤差が、比例の7〜12%から一次関数では2〜4%に下がった。
#
#音声や読ませ方によって話す速さが違うため、その組み合わせごとに別々の値を持つ。
#アラビア数字の文字数は発話時間とあまり比例しない
#(7240000は7文字だが「ななひゃくにじゅうよんまん」は12拍)ため、長さは拍数で数える。

BASE_RATE=200

#初期値(実測したことのない音声・読ませ方で使う)
DEFAULT_FIXED_SECONDS=0.58
DEFAULT_SECONDS_PER_MORA=0.126

#古い実測の重みを、1フレーズごとにこの割合へ減らす(直近およそ30フレーズを重く見る)
OBSERVATION_DECAY=0.97

#最近読んだフレーズの長さ(拍数)のばらつきが、平均のこの割合より小さいときは、
#固定分と1拍あたりを切り分けられないとみなし、固定分はそのままで1拍あたりだけを合わせる
MIN_RELATIVE_SPREAD=0.15

#値として認める範囲(これを外れる推定は、測定の乱れとみなして使わない)
FIXED_SECONDS_RANGE=(0.0,2.0)
SECONDS_PER_MORA_RANGE=(0.01,1.0)

#保存形式の版。2以前(比例だけの値)は固定分が混ざった値なので、読み込み時に捨てる
CALIBRATION_FORMAT_VERSION=3

#速さの効き方(指数)。話す時間が「(BASE_RATE÷発話速度)のk乗」に比例するとみなす。
#Macのsayは速度に正確に反比例する(k=1)が、ブラウザの読み上げ(Windowsの音声など)は
#速度を上げても思ったほど速くならない(実測でk≈0.73)。音声ごとに測って持つ。
DEFAULT_RATE_EXPONENT=1.0
RATE_EXPONENT_RANGE=(0.2,1.5)


class SpeechTimingModel:
    """1つの「音声|読ませ方」について、発話時間の一次関数(固定分と1拍あたりの秒数)を持ち、
    実測を受け取るたびに学び直す。

    学び直しは、最近の実測ほど重くした最小二乗法で行う。そのための集計値
    (重みの合計、xの合計、yの合計、x²の合計、x·yの合計)を持っている。
    xは「BASE_RATEに換算した拍数」、yは「実際にかかった秒数」。
    rate_exponentは、その音声の速さの効き方(DEFAULT_RATE_EXPONENTの説明を参照)。
    音声ごとの値なので、ここには保存せず、_get_timing_model()が毎回設定する。"""

    def __init__(self,fixed_seconds=DEFAULT_FIXED_SECONDS,
                 seconds_per_mora=DEFAULT_SECONDS_PER_MORA,sums=None):
        self.fixed_seconds=fixed_seconds
        self.seconds_per_mora=seconds_per_mora
        self.sums=list(sums) if sums else [0.0,0.0,0.0,0.0,0.0]
        self.rate_exponent=DEFAULT_RATE_EXPONENT

    def _scaled_morae(self,mora_count,rate):
        """拍数を、BASE_RATEで話したときの長さに換算する(速く話すほど短くなる)"""
        return mora_count*(BASE_RATE/rate)**self.rate_exponent

    def predict_seconds(self,mora_count,rate):
        return self.fixed_seconds+self.seconds_per_mora*self._scaled_morae(mora_count,rate)

    def observe(self,mora_count,rate,actual_seconds):
        """1フレーズぶんの実測を反映する。"""
        if mora_count<=0 or rate<=0:
            return
        predicted=self.predict_seconds(mora_count,rate)
        if not (predicted/3<actual_seconds<predicted*3):
            #極端な値(エンジンの起動待ちなどで大きくずれた場合)は外れ値として無視
            return

        x=self._scaled_morae(mora_count,rate)
        y=actual_seconds
        weight,sum_x,sum_y,sum_xx,sum_xy=(v*OBSERVATION_DECAY for v in self.sums)
        self.sums=[weight+1,sum_x+x,sum_y+y,sum_xx+x*x,sum_xy+x*y]
        self._refit()

    def _refit(self):
        weight,sum_x,sum_y,sum_xx,sum_xy=self.sums
        mean_x=sum_x/weight
        mean_y=sum_y/weight
        variance=max(0.0,sum_xx/weight-mean_x**2)

        #長さのばらつきが十分あれば、固定分と1拍あたりの両方を求める
        if variance**0.5>=mean_x*MIN_RELATIVE_SPREAD:
            slope=(sum_xy/weight-mean_x*mean_y)/variance
            intercept=mean_y-slope*mean_x
            if (SECONDS_PER_MORA_RANGE[0]<slope<SECONDS_PER_MORA_RANGE[1]
                    and FIXED_SECONDS_RANGE[0]<=intercept<=FIXED_SECONDS_RANGE[1]):
                self.fixed_seconds=intercept
                self.seconds_per_mora=slope
                return

        #同じ長さばかりで切り分けられないときは、固定分はそのままで、1拍あたりだけを合わせる
        per_mora=(mean_y-self.fixed_seconds)/mean_x
        if SECONDS_PER_MORA_RANGE[0]<per_mora<SECONDS_PER_MORA_RANGE[1]:
            self.seconds_per_mora=per_mora

    def to_dict(self):
        return {
            "fixed_seconds":self.fixed_seconds,
            "seconds_per_mora":self.seconds_per_mora,
            "sums":list(self.sums),
        }

    @classmethod
    def from_dict(cls,data):
        """保存された値から作り直す。値が壊れていればValueError/TypeErrorを送出する。"""
        fixed_seconds=float(data["fixed_seconds"])
        seconds_per_mora=float(data["seconds_per_mora"])
        sums=[float(v) for v in data.get("sums",[])]
        if len(sums)!=5 or sums[0]<=0:
            sums=None
        if not (FIXED_SECONDS_RANGE[0]<=fixed_seconds<=FIXED_SECONDS_RANGE[1]
                and SECONDS_PER_MORA_RANGE[0]<seconds_per_mora<SECONDS_PER_MORA_RANGE[1]):
            raise ValueError("範囲外の値です")
        return cls(fixed_seconds,seconds_per_mora,sums)


#「音声|読ませ方」のキー -> SpeechTimingModel
_timing_models={}

#音声 -> 速さの効き方(指数)。記録がない音声はDEFAULT_RATE_EXPONENT
_rate_exponents={}

#最後に使った発話速度(WPM)。速度のスピンボックスの表示を、次回起動時に戻すために保存する。
#見積もりはBASE_RATEを基準にしているため、この値を変えても補正値は変わらない。
_reference_rate=200


def calibration_key(voice_id,options):
    """キャリブレーション値を区別するキー(音声と読ませ方の組み合わせ)"""
    voice_part=voice_id if voice_id else "default"
    return f"{voice_part}|{options.style}"


def _voice_part(voice_id):
    return voice_id if voice_id else "default"


def _get_timing_model(voice_id,options):
    key=calibration_key(voice_id,options)
    if key not in _timing_models:
        _timing_models[key]=SpeechTimingModel()
    model=_timing_models[key]
    model.rate_exponent=_rate_exponents.get(_voice_part(voice_id),DEFAULT_RATE_EXPONENT)
    return model


def fit_rate_exponent(samples):
    """いくつかの発話速度で同じフレーズを読んだ実測から、速さの効き方(指数)を求める。
    samplesは(発話速度, 話した秒数)のリスト。発話速度は2種類以上必要。
    log(秒数) と log(発話速度) の関係を直線で近似し、その傾き(の符号を反転したもの)を指数とする。
    範囲外になったとき・求められないときはNoneを返す。"""
    points=[(math.log(rate),math.log(seconds)) for rate,seconds in samples if rate>0 and seconds>0]
    if len({x for x,_ in points})<2:
        return None
    mean_x=sum(x for x,_ in points)/len(points)
    mean_y=sum(y for _,y in points)/len(points)
    variance=sum((x-mean_x)**2 for x,_ in points)
    slope=sum((x-mean_x)*(y-mean_y) for x,y in points)/variance
    exponent=-slope
    if not (RATE_EXPONENT_RANGE[0]<=exponent<=RATE_EXPONENT_RANGE[1]):
        return None
    return exponent


def get_rate_exponent(voice_id):
    return _rate_exponents.get(_voice_part(voice_id),DEFAULT_RATE_EXPONENT)


def set_rate_exponent(voice_id,exponent):
    """音声の速さの効き方(指数)を記録する。
    これまでの実測は古い指数で換算した値なので、その音声の補正値の集計は捨てて学び直す
    (固定分・1拍あたりの値そのものは、学び直しの出発点として残す)。"""
    voice_part=_voice_part(voice_id)
    _rate_exponents[voice_part]=exponent
    for key,model in _timing_models.items():
        if key.split("|")[0]==voice_part:
            model.sums=[0.0,0.0,0.0,0.0,0.0]


def get_reference_rate():
    return _reference_rate


def set_reference_rate(new_rate):
    """最後に使った発話速度を記録する(次回起動時に、速度のスピンボックスの表示を戻すため)。"""
    global _reference_rate
    if new_rate>0:
        _reference_rate=new_rate


def get_calibration_state():
    """キャリブレーションの内部状態を、保存できる形(辞書)で取り出す。
    アプリ終了時にapp_settings.py経由でJSONへ保存するために使う。"""
    return {
        "version":CALIBRATION_FORMAT_VERSION,
        "reference_rate":_reference_rate,
        "timing_models":{key:model.to_dict() for key,model in _timing_models.items()},
        "rate_exponents":dict(_rate_exponents),
    }


def load_calibration_state(state):
    """get_calibration_state()で取り出した状態を復元する。
    起動時にapp_settings.py経由で読み込んだ内容を反映するために使う。
    stateが不正な形でも、ここで吸収してデフォルト値のまま動き続ける。

    旧形式(版2以前)の値は、固定分が混ざった比例の値で使えないため、
    基準の速度(reference_rate)だけを引き継ぐ。補正値は初期値から学び直す。"""
    global _reference_rate
    if not isinstance(state,dict):
        return
    try:
        _reference_rate=int(state.get("reference_rate",_reference_rate))
    except (TypeError,ValueError):
        pass

    if state.get("version")!=CALIBRATION_FORMAT_VERSION:
        return

    #速さの効き方は後から加えた項目なので、無い保存データでもそのまま読める(全音声が既定値になる)
    saved_exponents=state.get("rate_exponents")
    if isinstance(saved_exponents,dict):
        for voice_part,value in saved_exponents.items():
            try:
                exponent=float(value)
            except (TypeError,ValueError):
                continue
            if RATE_EXPONENT_RANGE[0]<=exponent<=RATE_EXPONENT_RANGE[1]:
                _rate_exponents[str(voice_part)]=exponent

    saved_models=state.get("timing_models")
    if not isinstance(saved_models,dict):
        return
    for key,data in saved_models.items():
        try:
            _timing_models[str(key)]=SpeechTimingModel.from_dict(data)
        except (KeyError,TypeError,ValueError,AttributeError):
            #壊れた値の組み合わせだけを捨て、ほかは復元する
            continue


def compute_auto_rate(body_parts,target_seconds,pause_per_gap,voice_id,options):
    """目標秒数・本文の拍数・これまでのキャリブレーションから、
    ちょうど良さそうな発話速度(WPM)を逆算する。

    目標秒数 = 間の合計 + フレーズ数×固定分 + 1拍あたり×拍数×(BASE_RATE÷速度)^k
    を、速度について解く(kはその音声の速さの効き方。sayでは1)。"""
    model=_get_timing_model(voice_id,options)
    num_gaps=max(0,len(body_parts)-1)
    total_pause=pause_per_gap*num_gaps
    total_fixed=model.fixed_seconds*len(body_parts)
    #速度で伸び縮みする部分に使える時間。極端に短くなりすぎないよう、最低1秒は確保する
    speaking_budget=max(1.0,target_seconds-total_pause-total_fixed)

    mora_count=sum(count_phrase_morae(p,options) for p in body_parts)
    if mora_count<=0:
        return _reference_rate

    computed_rate=BASE_RATE*(model.seconds_per_mora*mora_count/speaking_budget)**(1/model.rate_exponent)
    return int(max(80,min(600,computed_rate)))


def update_calibration(phrase,actual_seconds,rate_used,voice_id,options):
    """実際にかかった時間から、その「音声|読ませ方」の見積もりを学び直す。
    rate_usedは、そのフレーズを読んだときの実際の発話速度(WPM)。"""
    model=_get_timing_model(voice_id,options)
    model.observe(count_phrase_morae(phrase,options),rate_used,actual_seconds)


#==============================
# 音声一覧の取得
#==============================

_voices_cache=None


def get_available_voices():
    """利用可能な音声を[(表示名, voice_id), ...]で返す(先頭に「既定の音声」を追加)。
    一度取得した結果はキャッシュする。
    macOSは`say -v ?`から、それ以外はpyttsx3から取得する。"""
    global _voices_cache
    if _voices_cache is not None:
        return _voices_cache

    voices=[("既定の音声",None)]

    if IS_MACOS:
        try:
            result=subprocess.run(
                ["say","-v","?"],capture_output=True,text=True,timeout=5
            )
            for line in result.stdout.splitlines():
                line=line.strip()
                if not line:
                    continue
                #出力例: "Kyoko               ja_JP    # こんにちは、私の名前はKyokoです。"
                #音声名自体に空白を含むことがある(例:"Eddy (English (US))")ため、
                #名前と言語コードの区切りは「2文字以上の連続した空白」で判定する
                fields=re.split(r"\s{2,}",line)
                name=fields[0].strip() if fields else ""
                if name:
                    voices.append((name,name))
        except Exception:
            #音声一覧が取れなくても、「既定の音声」だけで動作は続けられるようにする
            pass
    elif pyttsx3 is not None:
        try:
            probe_engine=pyttsx3.init()
            for v in probe_engine.getProperty("voices"):
                voices.append((v.name,v.id))
            probe_engine.stop()
        except Exception:
            pass

    _voices_cache=voices
    return _voices_cache


def is_available():
    """この環境で読み上げ自体が使えるか(macOSならsayコマンドが常にあるのでTrue、
    それ以外はpyttsx3が入っているかどうかで決まる)"""
    return IS_MACOS or (pyttsx3 is not None)


#==============================
# 実際の発話処理
#==============================

#macOS以外(pyttsx3を使う場合)で、runAndWait()が返った直後にエンジンをGCで
#破棄すると、環境によっては不安定になることがあるため、しばらく保持しておく。
_ENGINE_KEEPALIVE=[]
_ENGINE_KEEPALIVE_MAX=30


def speak_phrase(phrase,voice_id,rate,cancel_event=None):
    """1フレーズぶんだけを読み上げる(呼び出し元スレッドをブロックする)。
    macOSは標準の`say`コマンドを直接呼び出す(Pythonとの橋渡し部分がなく、
    最も安定して動く方法のため)。それ以外はpyttsx3を使う。
    rateは1分あたりの単語数の目安(words per minute)。

    cancel_event(threading.Event)がセットされたら、発話の途中でも
    できるだけ早く切り上げる。
    """
    if IS_MACOS:
        cmd=["say"]
        if voice_id:
            cmd+=["-v",voice_id]
        cmd+=["-r",str(rate)]
        cmd.append(phrase)

        #Popenにすることで、中断要求が来たときにプロセスごと止められるようにする
        process=subprocess.Popen(cmd)
        while process.poll() is None:
            if cancel_event is not None and cancel_event.is_set():
                process.terminate()
                break
            time.sleep(0.02)
    else:
        engine=pyttsx3.init()
        engine.setProperty("rate",rate)
        if voice_id:
            engine.setProperty("voice",voice_id)
        engine.say(phrase)

        #runAndWait()の代わりに自前でループを回すことで、発話の途中でも
        #cancel_eventを見て打ち切れるようにする(pyttsx3の外部ループ制御機能)
        engine.startLoop(False)
        while engine.isBusy():
            engine.iterate()
            if cancel_event is not None and cancel_event.is_set():
                engine.stop()
                break
            time.sleep(0.01)
        engine.endLoop()

        _ENGINE_KEEPALIVE.append(engine)
        while len(_ENGINE_KEEPALIVE)>_ENGINE_KEEPALIVE_MAX:
            _ENGINE_KEEPALIVE.pop(0)


def _interruptible_sleep(seconds,cancel_event):
    """time.sleep()を短い間隔に分割し、その間cancel_eventを見続けることで、
    間(ポーズ)の途中でも中断要求にすぐ反応できるようにする。"""
    step=0.02
    remaining=seconds
    while remaining>0:
        if cancel_event is not None and cancel_event.is_set():
            return
        this_step=min(step,remaining)
        time.sleep(this_step)
        remaining-=this_step


def speak_sequence(parts,rate,pause_per_gap,voice_id,options,cancel_event=None):
    """1問ぶんの読み上げを、最初から最後まで行う(呼び出し元スレッドをブロックする)。
    呼び出し側(main.py)は、これを別スレッドで実行すること。

    間(pause_per_gap)は固定値、速度(rate)は呼び出し側で決定済みのものを使う。
    「願いましては」は間の対象外(発話後すぐ次に進む)。
    optionsは、partsを作ったときの読ませ方(ReadingOptions。拍数の数え方と補正値の区別に使う)。

    cancel_event(threading.Event)がセットされたら、その時点で読み上げを打ち切る。

    戻り値は、実際にかかった秒数(中断された場合はそこまでの経過秒数)。
    """
    start_time=time.time()

    opening=parts[0]           # 「願いましては」
    body_parts=parts[1:]       # 各項の「◯◯円なり」等

    speak_phrase(opening,voice_id,rate,cancel_event)
    if cancel_event is not None and cancel_event.is_set():
        return time.time()-start_time

    for i,phrase in enumerate(body_parts):
        if cancel_event is not None and cancel_event.is_set():
            return time.time()-start_time

        phrase_start=time.time()
        speak_phrase(phrase,voice_id,rate,cancel_event)
        #中断で途中まで読んだフレーズは、短すぎる実測になるので補正に使わない
        if cancel_event is None or not cancel_event.is_set():
            update_calibration(phrase,time.time()-phrase_start,rate,voice_id,options)

        if cancel_event is not None and cancel_event.is_set():
            return time.time()-start_time

        #項と項の「間」。最後の項の後には入れない
        if i<len(body_parts)-1:
            _interruptible_sleep(pause_per_gap,cancel_event)

    return time.time()-start_time
